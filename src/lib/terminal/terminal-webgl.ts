import type { IDisposable, ITerminalAddon, Terminal } from "@xterm/xterm"
import { isRemoteLiteMode } from "@/lib/transport"

/**
 * 可见终端用 WebGL 渲染，DOM 渲染器兜底。
 *
 * - 只给可见终端挂 WebglAddon；隐藏后保留，直到上下文名额不够才被淘汰，来回切 tab 不重建。
 * - 同时持有的上下文不超过 MAX_CONTEXTS（WebKit 约 16 个上限），满了先淘汰最久没显示的隐藏终端；
 *   全是可见终端时新来的留在 DOM。
 * - dispose 释放 GL 上下文（xterm.js#6068）与共享图集错位（#6038 / #6014）由上游修复
 *   （addon-webgl 0.20 beta 起），这里不再自己补；`electron/e2e` 有卸载后上下文残留的回归用例。
 * - 字形图集要重建时（字体加载完、字号/DPR 变化、休眠唤醒后驱动可能静默弄坏纹理且不发
 *   contextlost，靠计时器断档检测）所有终端同帧一起清，再由各渲染器下一帧重画。
 * - 图集丢掉的页面画布宽高置 0：WebKit 要等 GC 收走画布元素才归还其显存。
 * - 初始化失败（没有 WebGL2，或 GPU 进程正在重启）：先用 DOM，隔一会儿再试；所有终端共用
 *   一个间隔，连续失败就翻倍，最长 MAX_RETRY_MS，成功一次就清零。
 * - 上下文丢失（显卡重置）：退回 DOM，仍可见就稍后重试；同一终端 LOSS_WINDOW_MS 内丢失
 *   MAX_CONTEXT_LOSSES 次，就等过这段时间再试，不反复触发崩溃。
 * - 排查用：localStorage `berth.terminal.renderer` 设为 `dom` 强制 DOM。
 */

export type WebglAddonLike = ITerminalAddon & {
  onContextLoss: (listener: () => void) => IDisposable
  onRemoveTextureAtlasCanvas: (
    listener: (canvas: HTMLCanvasElement) => void
  ) => IDisposable
  clearTextureAtlas: () => void
}

type WebglTerminal = Pick<Terminal, "loadAddon">

export interface TerminalWebglController {
  setVisible: (visible: boolean) => void
  /** 字体、字号、缩放、DPR 变化后清字形图集并整屏重画（所有 WebGL 终端同帧一起清）。 */
  refreshAtlas: () => void
  dispose: () => void
}

const RETRY_MS = 2000
const MAX_RETRY_MS = 5 * 60_000
const MAX_CONTEXTS = 6
const MAX_CONTEXT_LOSSES = 3
const LOSS_WINDOW_MS = 10 * 60_000
const WAKE_CHECK_MS = 15_000
/** 计时器两次触发间隔超过这个值，视为休眠唤醒。 */
const WAKE_GAP_MS = 60_000
const DEBUG_RENDERER_KEY = "berth.terminal.renderer"

interface Slot {
  visible: boolean
  lastVisibleAt: number
  addon: () => WebglAddonLike | null
  release: () => void
}

const holders = new Set<Slot>()
/** 连续失败的轮数，与下一轮最早的时间。 */
let initFailures = 0
let retryAt = 0

let clearTimer: ReturnType<typeof setTimeout> | null = null
let wakeTimer: ReturnType<typeof setInterval> | null = null
let lastWakeTick = 0

let addonModule: Promise<() => WebglAddonLike> | null = null
function loadWebglAddon(): Promise<() => WebglAddonLike> {
  addonModule ??= import("@xterm/addon-webgl").then(
    ({ WebglAddon }) =>
      () =>
        new WebglAddon() as unknown as WebglAddonLike,
    (error) => {
      addonModule = null
      throw error
    }
  )
  return addonModule
}

function forcedDom(): boolean {
  // 远程轻量模式禁用 WebGL：免去下载 addon-webgl，且避免移动端 GL 上下文丢失与耗电
  if (isRemoteLiteMode()) return true
  try {
    return localStorage.getItem(DEBUG_RENDERER_KEY) === "dom"
  } catch {
    return false
  }
}

/** 腾出一个上下文名额；全是可见终端时返回 false。 */
function reserveContext(): boolean {
  if (holders.size < MAX_CONTEXTS) return true
  let oldest: Slot | null = null
  for (const slot of holders) {
    if (slot.visible) continue
    if (!oldest || slot.lastVisibleAt < oldest.lastVisibleAt) oldest = slot
  }
  oldest?.release()
  return oldest !== null
}

function freeCanvas(canvas: unknown) {
  if (!(canvas instanceof HTMLCanvasElement)) return
  canvas.width = 0
  canvas.height = 0
}

/** 先全部清完再重画（重画由各渲染器排到下一帧），没有终端会按马上又被清掉的图集建模型。 */
function clearAllAtlases() {
  clearTimer = null
  for (const slot of holders) {
    try {
      slot.addon()?.clearTextureAtlas()
    } catch (error) {
      // 半死的上下文清不动不影响其他终端
      console.warn("[TerminalWebgl] clearTextureAtlas failed", error)
    }
  }
}

function scheduleClearAll() {
  clearTimer ??= setTimeout(clearAllAtlases, 0)
}

function syncWakeWatch() {
  if (holders.size > 0 && wakeTimer === null) {
    lastWakeTick = Date.now()
    wakeTimer = setInterval(() => {
      const now = Date.now()
      if (now - lastWakeTick > WAKE_GAP_MS) scheduleClearAll()
      lastWakeTick = now
    }, WAKE_CHECK_MS)
  } else if (holders.size === 0 && wakeTimer !== null) {
    clearInterval(wakeTimer)
    wakeTimer = null
  }
}

// 字体晚于图集加载完时，图集里是回退字体的字形，必须重建；全局只挂一次
if (typeof document !== "undefined") {
  document.fonts?.addEventListener("loadingdone", scheduleClearAll)
}

/** 几个终端同时失败只算一轮。 */
function noteInitFailure(error: unknown) {
  const now = Date.now()
  if (now < retryAt) return
  const wait = Math.min(RETRY_MS * 2 ** initFailures, MAX_RETRY_MS)
  initFailures++
  retryAt = now + wait
  // 到了最长间隔还不行，多半是这台机器用不了，不再每次都写日志
  if (wait < MAX_RETRY_MS)
    console.warn(
      `[TerminalWebgl] using DOM renderer, retry in ${wait / 1000}s`,
      error
    )
}

export function createTerminalWebglController(
  term: WebglTerminal,
  options: { createAddon?: () => Promise<() => WebglAddonLike> } = {}
): TerminalWebglController {
  const createAddon = options.createAddon ?? loadWebglAddon
  let addon: WebglAddonLike | null = null
  let listeners: IDisposable[] = []
  let loading = false
  let disposed = false
  let losses: number[] = []
  let retryTimer: ReturnType<typeof setTimeout> | null = null

  const slot: Slot = {
    visible: false,
    lastVisibleAt: 0,
    addon: () => addon,
    release,
  }

  function release() {
    holders.delete(slot)
    syncWakeWatch()
    for (const listener of listeners) listener.dispose()
    listeners = []
    const current = addon
    addon = null
    try {
      current?.dispose()
    } catch (error) {
      console.warn("[TerminalWebgl] dispose failed", error)
    }
  }

  function retryIn(ms: number) {
    if (disposed) return
    if (retryTimer !== null) clearTimeout(retryTimer)
    retryTimer = setTimeout(() => {
      retryTimer = null
      void acquire()
    }, ms)
  }

  /** 最近丢失太多次时，要等到什么时候。 */
  function lossesClearAt() {
    losses = losses.filter((at) => Date.now() - at < LOSS_WINDOW_MS)
    return losses.length < MAX_CONTEXT_LOSSES ? 0 : losses[0] + LOSS_WINDOW_MS
  }

  async function acquire() {
    if (addon || loading || disposed || !slot.visible || forcedDom()) return
    const wait = Math.max(retryAt, lossesClearAt()) - Date.now()
    if (wait > 0) return retryIn(wait)
    if (!reserveContext()) return
    loading = true
    holders.add(slot)
    syncWakeWatch()
    let next: WebglAddonLike | null = null
    try {
      const make = await createAddon()
      // 等模块期间被淘汰、隐藏或销毁：放弃这次
      if (disposed || !slot.visible || addon || !holders.has(slot)) {
        holders.delete(slot)
        syncWakeWatch()
        return
      }
      next = make()
      term.loadAddon(next)
      addon = next
      if (initFailures > 0)
        console.warn("[TerminalWebgl] WebGL renderer is back")
      initFailures = 0
      retryAt = 0
      listeners = [
        next.onContextLoss(onContextLoss),
        next.onRemoveTextureAtlasCanvas(freeCanvas),
      ]
    } catch (error) {
      holders.delete(slot)
      syncWakeWatch()
      noteInitFailure(error)
      retryIn(retryAt - Date.now())
      try {
        next?.dispose()
      } catch {
        // 半初始化的 addon 释放失败不影响 DOM 渲染
      }
    } finally {
      loading = false
    }
  }

  function onContextLoss() {
    losses.push(Date.now())
    const wait = Math.max(RETRY_MS, lossesClearAt() - Date.now())
    console.warn(
      `[TerminalWebgl] context lost, using DOM renderer, retry in ${Math.round(wait / 1000)}s`
    )
    release()
    retryIn(wait)
  }

  return {
    setVisible(visible) {
      if (disposed) return
      slot.visible = visible
      if (!visible) return
      slot.lastVisibleAt = performance.now()
      void acquire()
    },
    refreshAtlas() {
      if (addon) scheduleClearAll()
    },
    dispose() {
      disposed = true
      if (retryTimer !== null) clearTimeout(retryTimer)
      retryTimer = null
      release()
    },
  }
}

export function __resetTerminalWebglForTests(): void {
  holders.clear()
  initFailures = 0
  retryAt = 0
  addonModule = null
  if (clearTimer !== null) clearTimeout(clearTimer)
  if (wakeTimer !== null) clearInterval(wakeTimer)
  clearTimer = null
  wakeTimer = null
}
