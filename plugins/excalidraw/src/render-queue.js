// 缩略图渲染并发队列、LRU 内存缓存与大图压缩工具：防止画板或参考图较多时主线程阻塞和内存暴涨。

/**
 * 创建带并发上限与取消能力的任务队列。
 * @param {number} [concurrency]
 */
export function createRenderQueue(concurrency = 2) {
  let active = 0
  /** @type {Array<{ run: () => Promise<any>, resolve: (v: any) => void, reject: (e: any) => void, cancelled: boolean }>} */
  const pending = []

  const pump = () => {
    while (active < concurrency && pending.length > 0) {
      const job = pending.shift()
      if (!job || job.cancelled) continue
      active++
      const execute = () => {
        if (job.cancelled) {
          active--
          pump()
          return
        }
        Promise.resolve()
          .then(job.run)
          .then(
            (val) => {
              if (!job.cancelled) job.resolve(val)
            },
            (err) => {
              if (!job.cancelled) job.reject(err)
            }
          )
          .finally(() => {
            active--
            pump()
          })
      }
      // 让出一帧给 UI 滚动与点击响应，避免连续同步解析卡顿
      if (typeof requestIdleCallback === "function") {
        requestIdleCallback(execute, { timeout: 120 })
      } else {
        setTimeout(execute, 0)
      }
    }
  }

  /**
   * 入队执行；返回 `{ promise, cancel }`，元素离开视口或卸载时可取消排队。
   * @template T
   * @param {() => Promise<T>} run
   */
  function enqueue(run) {
    /** @type {{ run: () => Promise<T>, resolve: (v: T) => void, reject: (e: any) => void, cancelled: boolean }} */
    let job
    const promise = new Promise((resolve, reject) => {
      job = { run, resolve, reject, cancelled: false }
      pending.push(job)
      pump()
    })
    return {
      promise,
      cancel: () => {
        job.cancelled = true
      },
    }
  }

  return { enqueue }
}

/**
 * 简单 LRU 缓存（基于 Map 插入顺序），限制常驻内存的缩略图数量。
 * @param {number} [maxEntries]
 */
export function createLruCache(maxEntries = 120) {
  /** @type {Map<string, any>} */
  const map = new Map()
  return {
    get(/** @type {string} */ key) {
      if (!map.has(key)) return undefined
      const val = map.get(key)
      map.delete(key)
      map.set(key, val)
      return val
    },
    set(/** @type {string} */ key, /** @type {any} */ val) {
      if (map.has(key)) map.delete(key)
      map.set(key, val)
      while (map.size > maxEntries) {
        const oldest = map.keys().next().value
        if (oldest !== undefined) map.delete(oldest)
      }
    },
    has(/** @type {string} */ key) {
      return map.has(key)
    },
    clear() {
      map.clear()
    },
  }
}

/** 计算短指纹（djb2），用于生成安全的磁盘缩略图缓存键。 */
export function thumbCacheKey(/** @type {string} */ raw) {
  let h1 = 5381
  let h2 = 52711
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charCodeAt(i)
    h1 = ((h1 << 5) + h1 + ch) | 0
    h2 = ((h2 << 5) + h2) ^ ch
  }
  return `t-${(h1 >>> 0).toString(36)}-${(h2 >>> 0).toString(36)}`
}

/**
 * 将超大位图参考图缩放到合适尺寸（默认长边 ≤ 480px），显著降低侧栏滚动时的解码与显存开销。
 * SVG 或小图直接原样返回；非浏览器环境自动透传。
 * @param {string} dataUrl
 * @param {number} [maxDim]
 * @returns {Promise<string>}
 */
export async function downscaleDataUrl(dataUrl, maxDim = 480) {
  if (
    !dataUrl ||
    dataUrl.startsWith("data:image/svg+xml") ||
    dataUrl.length < 120_000 ||
    typeof document === "undefined" ||
    typeof Image === "undefined"
  ) {
    return dataUrl
  }
  return new Promise((resolve) => {
    const img = new Image()
    img.onload = () => {
      const w = img.naturalWidth
      const h = img.naturalHeight
      if (!w || !h || (w <= maxDim && h <= maxDim)) {
        resolve(dataUrl)
        return
      }
      const scale = Math.min(maxDim / w, maxDim / h)
      const canvas = document.createElement("canvas")
      canvas.width = Math.max(1, Math.round(w * scale))
      canvas.height = Math.max(1, Math.round(h * scale))
      const ctx = canvas.getContext("2d")
      if (!ctx) {
        resolve(dataUrl)
        return
      }
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
      try {
        resolve(canvas.toDataURL("image/webp", 0.82))
      } catch {
        try {
          resolve(canvas.toDataURL("image/jpeg", 0.82))
        } catch {
          resolve(dataUrl)
        }
      }
    }
    img.onerror = () => resolve(dataUrl)
    img.src = dataUrl
  })
}
