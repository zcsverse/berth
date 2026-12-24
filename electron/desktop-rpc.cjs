"use strict"

const path = require("node:path")

const { redactTokens } = require("./host-manager.cjs")

const ALLOWED_ERROR_CODES = new Set([
  "UNAVAILABLE",
  "UNAUTHORIZED",
  "INVALID_PARAMS",
  "TIMEOUT",
  "INTERNAL",
])

const DEFAULT_INITIAL_RETRY_MS = 250
const DEFAULT_MAX_RETRY_MS = 5_000
// 默认 WebSocket 发送缓冲区背压阈值（2 MiB）
const DEFAULT_BACKPRESSURE_THRESHOLD_BYTES = 2 * 1024 * 1024

/**
 * 构造带规范错误码的 RPC 错误对象。
 */
function createRpcError(code, message) {
  const err = new Error(message || code)
  err.code = ALLOWED_ERROR_CODES.has(code) ? code : "INTERNAL"
  return err
}

function normalizeError(err) {
  const code =
    err && typeof err.code === "string" && ALLOWED_ERROR_CODES.has(err.code)
      ? err.code
      : "INTERNAL"
  const message =
    err && typeof err.message === "string" && err.message
      ? err.message
      : String(err || "Internal error")
  return { code, message }
}

/**
 * DesktopRPC 客户端：
 * 连接 Rust Host 的 `ws://127.0.0.1:<port>/__berth/desktop-rpc`（带 Bearer rpcToken），
 * 接收来自 Host/CLI/Remote/Plugin 的受控桌面能力请求并分发执行，支持断线退避重连与流取消。
 */
class DesktopRpcClient {
  constructor(options = {}) {
    this.port = options.port || null
    this.rpcToken = options.rpcToken || ""
    this.handlers = options.handlers || {}
    this.getBrowserManager = options.getBrowserManager || (() => null)
    this.WebSocketImpl = options.WebSocketImpl || globalThis.WebSocket
    this.initialRetryMs = options.initialRetryMs ?? DEFAULT_INITIAL_RETRY_MS
    this.maxRetryMs = options.maxRetryMs ?? DEFAULT_MAX_RETRY_MS
    this.logger = options.logger || ((msg) => process.stderr.write(`${msg}\n`))

    this.ws = null
    this.closed = false
    this.connected = false
    this.retryCount = 0
    this.retryTimer = null
    /** @type {Map<string, string>} requestId -> streamId */
    this.activeStreams = new Map()
  }

  _log(message) {
    this.logger(redactTokens(message, [this.rpcToken]))
  }

  /**
   * 启动连接；若缺少 port 或 rpcToken 则跳过建连（兼容未开启 DesktopRPC 的旧宿主）。
   */
  connect() {
    if (this.closed) return
    if (!this.port || !this.rpcToken) {
      this._log("[desktop-rpc] skipped connect: missing port or rpcToken")
      return
    }
    if (typeof this.WebSocketImpl !== "function") {
      this._log("[desktop-rpc] WebSocket implementation unavailable")
      return
    }
    this._clearRetryTimer()
    this._teardownSocket()

    const url = `ws://127.0.0.1:${this.port}/__berth/desktop-rpc`
    let ws
    try {
      ws = new this.WebSocketImpl(url, {
        headers: {
          Authorization: `Bearer ${this.rpcToken}`,
        },
      })
    } catch (err) {
      this._log(
        `[desktop-rpc] failed to construct WebSocket: ${err?.message || err}`
      )
      this._scheduleReconnect()
      return
    }

    this.ws = ws

    ws.addEventListener("open", () => {
      if (this.ws !== ws) return
      this.connected = true
      this.retryCount = 0
      this._log(`[desktop-rpc] connected to 127.0.0.1:${this.port}`)
    })

    ws.addEventListener("message", (event) => {
      if (this.ws !== ws) return
      this._handleRawMessage(event.data).catch((err) => {
        this._log(
          `[desktop-rpc] unhandled message error: ${err?.message || err}`
        )
      })
    })

    ws.addEventListener("error", (event) => {
      if (this.ws !== ws) return
      const detail = event?.message || event?.error?.message || "socket error"
      this._log(`[desktop-rpc] socket error: ${detail}`)
    })

    ws.addEventListener("close", (event) => {
      if (this.ws !== ws) return
      this.connected = false
      this.ws = null
      this._stopAllStreams()
      if (!this.closed) {
        this._log(
          `[desktop-rpc] disconnected (code=${event?.code ?? 0}), scheduling reconnect`
        )
        this._scheduleReconnect()
      }
    })
  }

  /**
   * Host 重启轮换端口与凭证后调用，切换端点并立即重连。
   */
  updateEndpoint({ port, rpcToken }) {
    this.port = port || null
    this.rpcToken = rpcToken || ""
    this.retryCount = 0
    this._stopAllStreams()
    this._teardownSocket()
    if (!this.closed && this.port && this.rpcToken) {
      this.connect()
    }
  }

  /**
   * 优雅关闭客户端并停止所有退避重连与活跃流。
   */
  close() {
    this.closed = true
    this.connected = false
    this._clearRetryTimer()
    this._stopAllStreams()
    this._teardownSocket()
  }

  _clearRetryTimer() {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
  }

  _teardownSocket() {
    if (!this.ws) return
    const ws = this.ws
    this.ws = null
    this.connected = false
    try {
      ws.close()
    } catch {
      // ignore
    }
  }

  _scheduleReconnect() {
    if (this.closed || !this.port || !this.rpcToken) return
    this._clearRetryTimer()
    const delay = Math.min(
      this.initialRetryMs * Math.pow(2, this.retryCount),
      this.maxRetryMs
    )
    this.retryCount += 1
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      this.connect()
    }, delay)
  }

  /**
   * 检查当前 WebSocket 发送队列是否超过背压阈值（字节）。
   * 未连接时返回 false，已连接且 bufferedAmount 超过阈值时返回 true。
   */
  isBackpressured(thresholdBytes = DEFAULT_BACKPRESSURE_THRESHOLD_BYTES) {
    if (!this.ws || this.ws.readyState !== 1) return false
    const limit =
      typeof thresholdBytes === "number" &&
      Number.isFinite(thresholdBytes) &&
      thresholdBytes >= 0
        ? thresholdBytes
        : DEFAULT_BACKPRESSURE_THRESHOLD_BYTES
    const buffered = Number(this.ws.bufferedAmount)
    return Number.isFinite(buffered) && buffered > limit
  }

  _send(message) {
    if (!this.ws || this.ws.readyState !== 1) return false
    try {
      this.ws.send(JSON.stringify(message))
      return true
    } catch (err) {
      this._log(`[desktop-rpc] send failed: ${err?.message || err}`)
      return false
    }
  }

  _sendResponse(id, ok, resultOrError) {
    if (ok) {
      this._send({
        type: "response",
        id,
        ok: true,
        ...(resultOrError !== undefined ? { result: resultOrError } : {}),
      })
    } else {
      this._send({
        type: "response",
        id,
        ok: false,
        error: normalizeError(resultOrError),
      })
    }
  }

  _stopAllStreams() {
    if (this.activeStreams.size === 0) return
    const browserManager = this._resolveBrowserManager()
    const entries = Array.from(this.activeStreams.entries())
    this.activeStreams.clear()
    if (!browserManager) return
    for (const [, streamId] of entries) {
      try {
        Promise.resolve(browserManager.stopStream(streamId)).catch(() => {})
      } catch {
        // ignore
      }
    }
  }

  _resolveBrowserManager() {
    try {
      const bm = this.getBrowserManager ? this.getBrowserManager() : null
      if (bm && typeof bm.isAvailable === "function" && bm.isAvailable()) {
        return bm
      }
      return null
    } catch {
      return null
    }
  }

  async _handleRawMessage(rawData) {
    let text
    if (typeof rawData === "string") {
      text = rawData
    } else if (Buffer.isBuffer(rawData)) {
      text = rawData.toString("utf8")
    } else if (rawData instanceof ArrayBuffer) {
      text = Buffer.from(rawData).toString("utf8")
    } else if (ArrayBuffer.isView(rawData)) {
      text = Buffer.from(
        rawData.buffer,
        rawData.byteOffset,
        rawData.byteLength
      ).toString("utf8")
    } else if (rawData && typeof rawData.text === "function") {
      text = await rawData.text()
    } else {
      return
    }

    let msg
    try {
      msg = JSON.parse(text)
    } catch {
      this._log("[desktop-rpc] ignored malformed JSON frame")
      return
    }
    if (!msg || typeof msg !== "object") return

    if (msg.type === "cancel") {
      await this._handleCancel(msg)
      return
    }

    if (msg.type === "request") {
      await this._handleRequest(msg)
    }
  }

  async _handleCancel(msg) {
    const id = typeof msg.id === "string" ? msg.id : ""
    if (!id) return
    const streamId = this.activeStreams.get(id)
    if (!streamId) return
    this.activeStreams.delete(id)
    const bm = this._resolveBrowserManager()
    if (bm && typeof bm.stopStream === "function") {
      try {
        await bm.stopStream(streamId)
      } catch (err) {
        this._log(
          `[desktop-rpc] stopStream on cancel failed: ${err?.message || err}`
        )
      }
    }
  }

  async _handleRequest(req) {
    const id = typeof req.id === "string" ? req.id : ""
    if (!id) return

    const params =
      req.params && typeof req.params === "object" && !Array.isArray(req.params)
        ? req.params
        : {}
    const caller = typeof req.caller === "string" ? req.caller : "remote"
    const timeoutMs =
      typeof req.timeoutMs === "number" && req.timeoutMs > 0 ? req.timeoutMs : 0

    let responded = false
    let timer = null
    const finishOk = (result) => {
      if (responded) return
      responded = true
      if (timer) clearTimeout(timer)
      this._sendResponse(id, true, result)
    }
    const finishErr = (err) => {
      if (responded) return
      responded = true
      if (timer) clearTimeout(timer)
      this._sendResponse(id, false, err)
    }

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        finishErr(
          createRpcError(
            "TIMEOUT",
            `RPC request timed out after ${timeoutMs}ms`
          )
        )
      }, timeoutMs)
    }

    try {
      const result = await this._dispatchRequest(req.method, params, caller, id)
      finishOk(result)
    } catch (err) {
      finishErr(err)
    }
  }

  async _dispatchRequest(method, params, caller, reqId) {
    switch (method) {
      case "window.isVisible": {
        if (typeof this.handlers.windowIsVisible !== "function") {
          throw createRpcError(
            "UNAVAILABLE",
            "window.isVisible handler not registered"
          )
        }
        const visible = Boolean(
          await this.handlers.windowIsVisible(params, caller)
        )
        return { visible }
      }

      case "window.show": {
        if (typeof this.handlers.windowShow !== "function") {
          throw createRpcError(
            "UNAVAILABLE",
            "window.show handler not registered"
          )
        }
        await this.handlers.windowShow(params, caller)
        return { shown: true }
      }

      case "window.capture": {
        const file = typeof params.path === "string" ? params.path : ""
        if (!path.isAbsolute(file)) {
          throw createRpcError(
            "INVALID_PARAMS",
            "window.capture needs an absolute path"
          )
        }
        if (typeof this.handlers.windowCapture !== "function") {
          throw createRpcError(
            "UNAVAILABLE",
            "window.capture handler not registered"
          )
        }
        return await this.handlers.windowCapture(file)
      }

      case "desktop.openPath": {
        const targetPath =
          typeof params.path === "string" ? params.path.trim() : ""
        if (!targetPath) {
          throw createRpcError("INVALID_PARAMS", "Missing required param: path")
        }
        if (typeof this.handlers.openPath !== "function") {
          throw createRpcError(
            "UNAVAILABLE",
            "desktop.openPath handler not registered"
          )
        }
        await this.handlers.openPath(targetPath, caller)
        return { opened: true }
      }

      case "desktop.openUrl": {
        const url = typeof params.url === "string" ? params.url.trim() : ""
        if (!url) {
          throw createRpcError("INVALID_PARAMS", "Missing required param: url")
        }
        if (typeof this.handlers.openUrl !== "function") {
          throw createRpcError(
            "UNAVAILABLE",
            "desktop.openUrl handler not registered"
          )
        }
        await this.handlers.openUrl(url, caller)
        return { opened: true }
      }

      case "browser.action": {
        const bm = this._resolveBrowserManager()
        if (!bm) {
          throw createRpcError(
            "UNAVAILABLE",
            "Embedded browser is not available"
          )
        }
        const action =
          typeof params.action === "string" ? params.action.trim() : ""
        if (!action) {
          throw createRpcError(
            "INVALID_PARAMS",
            "Missing required param: action"
          )
        }
        let payload
        if (
          params.payload &&
          typeof params.payload === "object" &&
          !Array.isArray(params.payload)
        ) {
          payload = params.payload
        } else {
          // 兼容 CLI / MCP 扁平传参（{ action, tabId, ... }）
          const { action: _action, ...rest } = params
          payload = rest
        }
        return await bm.handleAction(action, payload, caller)
      }

      case "browser.streamStart": {
        const bm = this._resolveBrowserManager()
        if (!bm) {
          throw createRpcError(
            "UNAVAILABLE",
            "Embedded browser is not available"
          )
        }
        const streamId =
          typeof params.streamId === "string" && params.streamId.trim()
            ? params.streamId.trim()
            : reqId
        this.activeStreams.set(reqId, streamId)
        try {
          await bm.startStream(
            streamId,
            params,
            (payload, done) => {
              this._send({
                type: "stream",
                id: reqId,
                payload,
                ...(done ? { done: true } : {}),
              })
              if (done) {
                this.activeStreams.delete(reqId)
              }
            },
            {
              isBackpressured: (thresholdBytes) =>
                this.isBackpressured(thresholdBytes),
            }
          )
          return { streamId }
        } catch (err) {
          this.activeStreams.delete(reqId)
          throw err
        }
      }

      case "browser.streamStop": {
        const bm = this._resolveBrowserManager()
        if (!bm) {
          throw createRpcError(
            "UNAVAILABLE",
            "Embedded browser is not available"
          )
        }
        const streamId =
          typeof params.streamId === "string" && params.streamId.trim()
            ? params.streamId.trim()
            : ""
        if (!streamId) {
          throw createRpcError(
            "INVALID_PARAMS",
            "Missing required param: streamId"
          )
        }
        for (const [key, val] of this.activeStreams.entries()) {
          if (val === streamId) {
            this.activeStreams.delete(key)
          }
        }
        await bm.stopStream(streamId)
        return { stopped: true, streamId }
      }

      default:
        throw createRpcError(
          "INVALID_PARAMS",
          `Unknown DesktopRPC method: ${method}`
        )
    }
  }
}

module.exports = {
  DesktopRpcClient,
  createRpcError,
  DEFAULT_BACKPRESSURE_THRESHOLD_BYTES,
}
