// @ts-check
/// <reference path="../../berth-plugin.d.ts" />
// 阅读区监控页：一机一行的总览表，选中的设备在行下展开单机曲线。每台设备自己链式轮询；
// 侧栏不轮询。openView 的 tab id 含参数，不同 device 会新开 tab，所以这里只开一个
// 总览 tab，选中的设备经 storage / onSelect 在页内切换。

import { polyline, pushRing, rates, tone } from "./metrics.js"

const TEXT = {
  "zh-CN": {
    title: "监控",
    overview: "总览",
    empty: "还没有设备。",
    loading: "读取中…",
    outdated: "对方 Berth 需升级后才能看资源",
    noBerth: "对方没装 Berth，或 berth 不在 PATH",
    offline: "连不上",
    cols: {
      status: "状态",
      name: "名称",
      cpu: "CPU",
      mem: "内存",
      disk: "磁盘",
      net: "网速",
      load: "负载",
      up: "在线时长",
    },
    terminal: "打开终端",
    setupKey: "配置免密",
    disks: "磁盘",
    online: "在线",
    alerts: "告警",
  },
  en: {
    title: "Monitor",
    overview: "Overview",
    empty: "No devices yet.",
    loading: "Loading…",
    outdated: "Berth there needs an upgrade before resources can be read",
    noBerth: "Berth is not installed there, or berth is not on PATH",
    offline: "Unreachable",
    cols: {
      status: "Status",
      name: "Name",
      cpu: "CPU",
      mem: "Memory",
      disk: "Disk",
      net: "Net",
      load: "Load",
      up: "Uptime",
    },
    terminal: "Open terminal",
    setupKey: "Set up key login",
    disks: "Disks",
    online: "Online",
    alerts: "Alerts",
  },
}

await berth.ready
const t = berth.ui.locale.startsWith("zh") ? TEXT["zh-CN"] : TEXT.en
const api = berth.devices
const CPU_CAP = 200

/**
 * @param {string} tag
 * @param {Record<string, any>} [props]
 * @param {(Node | string | null | false)[]} [children]
 */
const SVG = new Set(["svg", "polyline", "polygon", "line", "path"])

function h(tag, props = {}, children = []) {
  const el = SVG.has(tag)
    ? document.createElementNS("http://www.w3.org/2000/svg", tag)
    : document.createElement(tag)
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith("on")) el.addEventListener(key.slice(2), value)
    else if (value === true) el.setAttribute(key, "")
    else if (value !== false && value != null)
      el.setAttribute(key, String(value))
  }
  for (const child of children) if (child) el.append(child)
  return el
}

/** @param {number} n */
function fmtBytes(n) {
  if (n == null || Number.isNaN(n)) return "—"
  const units = ["B", "KB", "MB", "GB", "TB"]
  let value = n
  let i = 0
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024
    i++
  }
  return `${value >= 10 || i === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[i]}`
}

/** @param {number | null | undefined} n */
const fmtPct = (n) => (n == null || Number.isNaN(n) ? "—" : `${Math.round(n)}%`)
/** @param {number | null | undefined} n */
const fmtRate = (n) => (n == null ? "—" : `${fmtBytes(n)}/s`)

/**
 * @param {number[]} values
 * @param {number} width
 * @param {number} height
 * @param {number | undefined} max
 * @param {string} [toneName]
 */
/** 铺满宽度的面积图。`max` 缺省按数据峰值缩放，波动才看得出来。 */
function wave(values, height, max, toneName, extra = []) {
  const width = 600
  const plot = Math.max(height - 8, 8)
  const line = polyline(values, width, plot, max)
  if (!line) return h("div", { class: "wave empty" })
  const other = extra.length ? polyline(extra, width, plot, max) : ""
  return h(
    "svg",
    {
      class: `wave tone-${toneName || "ok"}`,
      viewBox: `0 0 ${width} ${height}`,
      preserveAspectRatio: "none",
      width: "100%",
      height,
    },
    [
      h("line", {
        class: "grid",
        x1: 0,
        y1: plot / 2,
        x2: width,
        y2: plot / 2,
      }),
      h("polygon", { points: `0,${plot} ${line} ${width},${plot}` }),
      h("polyline", { points: line }),
      other ? h("polyline", { class: "alt", points: other }) : null,
    ]
  )
}

/** @type {import("berth").DeviceInfo[]} */
let devices = []
/** @type {number | null} */
let mode = null

/**
 * @typedef {{
 *   timer: ReturnType<typeof setTimeout> | null,
 *   prev: { at: number, rx: number, tx: number } | null,
 *   rx: number | null,
 *   tx: number | null,
 *   cpu: number[],
 *   mem: number[],
 *   rxSeries: number[],
 *   txSeries: number[],
 *   stats: import("berth").DeviceStats | null,
 *   hint: string | null,
 *   error: string | null,
 * }} Slot
 */

/** @type {Map<number, Slot>} */
const polls = new Map()

/** @returns {Slot} */
function emptySlot() {
  return {
    timer: null,
    prev: null,
    rx: null,
    tx: null,
    cpu: [],
    mem: [],
    rxSeries: [],
    txSeries: [],
    stats: null,
    hint: null,
    error: null,
  }
}

/** @param {import("berth").DeviceInfo} device @param {Slot} slot */
function nextDelay(device, slot) {
  if (device.status !== "online" || slot.hint || slot.error) return 15_000
  return 3_000
}

/** @param {number} id */
let pageVisible = true

function arm(id, delay) {
  const slot = polls.get(id)
  const device = devices.find((item) => item.id === id)
  if (!slot || !device || !pageVisible) return
  if (slot.timer) clearTimeout(slot.timer)
  slot.timer = setTimeout(() => void tick(id), delay)
}

/** @param {number} id */
async function tick(id) {
  const slot = polls.get(id)
  const device = devices.find((item) => item.id === id)
  if (!slot || !device || !pageVisible) return
  slot.timer = null
  try {
    const stats = await api.stats(id)
    const rate = rates(slot.prev, {
      at: stats.at,
      rx: stats.net.rx,
      tx: stats.net.tx,
    })
    slot.prev = { at: stats.at, rx: stats.net.rx, tx: stats.net.tx }
    if (rate) {
      slot.rx = rate.rx
      slot.tx = rate.tx
      pushRing(slot.rxSeries, rate.rx, CPU_CAP)
      pushRing(slot.txSeries, rate.tx, CPU_CAP)
    }
    const memPct = stats.memory.total
      ? (stats.memory.used / stats.memory.total) * 100
      : 0
    pushRing(slot.cpu, stats.cpu.percent, CPU_CAP)
    pushRing(slot.mem, memPct, CPU_CAP)
    slot.stats = stats
    slot.hint = null
    slot.error = null
    arm(id, nextDelay(device, slot))
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error)
    slot.hint =
      text === "device.berthOutdated"
        ? t.outdated
        : text === "device.noBerth"
          ? t.noBerth
          : null
    slot.error = slot.hint ? null : text
    arm(id, 15_000)
  }
  render()
}

function syncPolls() {
  const ids = new Set(devices.map((device) => device.id))
  for (const [id, slot] of polls) {
    if (ids.has(id)) continue
    if (slot.timer) clearTimeout(slot.timer)
    polls.delete(id)
  }
  for (const device of devices) {
    if (polls.has(device.id)) continue
    polls.set(device.id, emptySlot())
    arm(device.id, 0)
  }
}

function pause() {
  for (const slot of polls.values()) {
    if (slot.timer) clearTimeout(slot.timer)
    slot.timer = null
  }
}

function resume() {
  for (const device of devices) arm(device.id, 0)
}

/** @param {number | null} id */
async function show(id) {
  mode = id
  await berth.storage.set("monitor", { device: id }).catch(() => {})
  render()
}

async function readMode() {
  const saved = await berth.storage.get("monitor").catch(() => null)
  const device = saved && typeof saved.device === "number" ? saved.device : null
  if (device !== mode) {
    mode = device
    render()
  }
}

/** @type {ReturnType<typeof setTimeout> | null} */
let modeTimer = null
function watchMode() {
  if (modeTimer) clearTimeout(modeTimer)
  if (!pageVisible) return
  modeTimer = setTimeout(() => {
    void readMode().finally(watchMode)
  }, 300)
}

/** @param {Slot | undefined} slot @param {import("berth").DeviceInfo} device */
function rowHint(slot, device) {
  if (slot?.hint) return slot.hint
  if (slot?.error) return slot.error
  if (device.status !== "online") return t.offline
  if (!slot?.stats) return t.loading
  return null
}

/** 按最近峰值放大，小抖动也能看出起伏；设下限免得一条平线贴顶。 */
function zoom(values, floor) {
  const peak = values.reduce((max, value) => Math.max(max, value), 0)
  return Math.max(peak * 1.25, floor)
}

/** @param {number | null | undefined} sec */
function fmtUptime(sec) {
  if (!sec) return "—"
  const d = Math.floor(sec / 86400)
  const hr = Math.floor((sec % 86400) / 3600)
  if (d) return `${d}d ${hr}h`
  const m = Math.floor((sec % 3600) / 60)
  return hr ? `${hr}h ${m}m` : `${m}m`
}

/** 表格里要用的派生值，告警统计和单元格共用。 @param {Slot | undefined} slot */
function figures(slot) {
  const stats = slot?.stats
  if (!stats) return null
  const mem = stats.memory.total
    ? (stats.memory.used / stats.memory.total) * 100
    : null
  // 磁盘列显示最满的挂载点
  const disk = stats.disks.reduce(
    (worst, item) =>
      item.total && (item.used / item.total) * 100 > (worst?.pct ?? -1)
        ? { mount: item.mount, pct: (item.used / item.total) * 100 }
        : worst,
    /** @type {{ mount: string, pct: number } | null} */ (null)
  )
  // 负载按核数折成百分比来判断阈值
  const load = stats.load ? stats.load[0] : null
  const loadPct =
    load != null && stats.cpu.cores ? (load / stats.cpu.cores) * 100 : null
  return { stats, cpu: stats.cpu.percent, mem, disk, load, loadPct }
}

/** @param {number | null | undefined} pct @param {string} [title] */
function meter(pct, title) {
  if (pct == null) return h("span", { class: "muted" }, ["—"])
  const toneName = tone(pct)
  return h("div", { class: "meter", title }, [
    h("div", { class: `bar tone-${toneName}` }, [
      h("span", { style: `width:${Math.min(pct, 100)}%` }),
    ]),
    h("span", { class: `num tone-${toneName}` }, [fmtPct(pct)]),
  ])
}

/** @param {import("berth").DeviceInfo} device @param {Slot | undefined} slot */
function deviceRow(device, slot) {
  const open = mode === device.id
  const f = figures(slot)
  const hint = rowHint(slot, device)
  const head = [
    h("td", { class: "status" }, [
      h("span", { class: "dot", "data-state": device.status }),
    ]),
    h("td", { class: "name" }, [
      h("span", { class: "caret" }, [open ? "▾" : "▸"]),
      h("strong", {}, [device.name]),
    ]),
  ]
  if (!f)
    return h(
      "tr",
      { class: "clickable", onclick: () => void show(open ? null : device.id) },
      [...head, h("td", { colspan: 6, class: "muted" }, [hint ?? ""])]
    )
  return h(
    "tr",
    {
      class: "clickable",
      "data-open": open,
      onclick: () => void show(open ? null : device.id),
    },
    [
      ...head,
      h("td", {}, [
        h("div", { class: "meter" }, [
          spark(slot?.cpu ?? [], zoom(slot?.cpu ?? [], 8), tone(f.cpu)),
          h("span", { class: `num tone-${tone(f.cpu)}` }, [fmtPct(f.cpu)]),
        ]),
      ]),
      h("td", {}, [
        meter(
          f.mem,
          `${fmtBytes(f.stats.memory.used)} / ${fmtBytes(f.stats.memory.total)}`
        ),
      ]),
      h("td", {}, [meter(f.disk?.pct, f.disk?.mount)]),
      h("td", {}, [
        h("div", { class: "meter" }, [
          spark(
            slot?.rxSeries ?? [],
            zoom([...(slot?.rxSeries ?? []), ...(slot?.txSeries ?? [])], 1),
            "ok",
            slot?.txSeries
          ),
          h("span", { class: "num net" }, [
            `↓${fmtRate(slot?.rx)} ↑${fmtRate(slot?.tx)}`,
          ]),
        ]),
      ]),
      h("td", { class: `num tone-${tone(f.loadPct)}` }, [
        f.load == null ? "—" : f.load.toFixed(2),
      ]),
      h("td", { class: "num muted" }, [fmtUptime(f.stats.uptime)]),
    ]
  )
}

/** 行内迷你曲线。 @param {number[]} values @param {number} max @param {string} toneName @param {number[]} [extra] */
function spark(values, max, toneName, extra) {
  const el = wave(values, 22, max, toneName, extra)
  el.classList.add("spark")
  return el
}

function renderOverview() {
  if (!devices.length) return h("p", { class: "muted" }, [t.empty])
  const online = devices.filter((d) => d.status === "online").length
  const alerts = devices.filter((d) => {
    const f = figures(polls.get(d.id))
    return (
      f && [f.cpu, f.mem, f.disk?.pct, f.loadPct].some((v) => tone(v) !== "ok")
    )
  }).length
  const rows = devices.flatMap((device) => {
    const slot = polls.get(device.id)
    const row = deviceRow(device, slot)
    if (mode !== device.id || !slot) return [row]
    return [
      row,
      h("tr", { class: "expand" }, [
        h("td", { colspan: 8 }, [renderDetail(device, slot)]),
      ]),
    ]
  })
  return h("div", {}, [
    h("div", { class: "summary row" }, [
      h("h2", { class: "grow" }, [t.overview]),
      h("span", { class: "small muted" }, [
        `${t.online} ${online}/${devices.length}`,
      ]),
      alerts
        ? h("span", { class: "small tone-danger" }, [`${t.alerts} ${alerts}`])
        : null,
    ]),
    h("table", { class: "monitor" }, [
      h("thead", {}, [
        h("tr", {}, [
          h("th", {}, []),
          h("th", {}, [t.cols.name]),
          h("th", {}, ["CPU"]),
          h("th", {}, [t.cols.mem]),
          h("th", {}, [t.cols.disk]),
          h("th", {}, [t.cols.net]),
          h("th", {}, [t.cols.load]),
          h("th", {}, [t.cols.up]),
        ]),
      ]),
      h("tbody", {}, rows),
    ]),
  ])
}

/** 展开行：单机大曲线与各挂载点。 @param {import("berth").DeviceInfo} device @param {Slot} slot */
function renderDetail(device, slot) {
  const stats = slot.stats
  const cpu = stats?.cpu.percent ?? null
  const memPct = stats?.memory.total
    ? (stats.memory.used / stats.memory.total) * 100
    : null
  const chart = (label, values, max, toneName, caption) =>
    h("section", {}, [
      h("div", { class: "row" }, [
        h("h3", { class: "grow" }, [label]),
        h("span", { class: `small tone-${toneName}` }, [caption ?? ""]),
      ]),
      wave(values, 96, max, toneName),
    ])
  return h("div", { class: "detail" }, [
    stats
      ? h("p", { class: "small muted" }, [
          `${stats.host} · ${stats.os} ${stats.arch} · ${stats.cpu.cores} cores`,
        ])
      : null,
    h("div", { class: "charts" }, [
      chart(
        "CPU",
        slot.cpu,
        zoom(slot.cpu, 8),
        tone(cpu),
        stats ? fmtPct(cpu) : null
      ),
      chart(
        t.cols.mem,
        slot.mem,
        100,
        tone(memPct),
        stats
          ? `${fmtBytes(stats.memory.used)} / ${fmtBytes(stats.memory.total)}`
          : null
      ),
      h("section", {}, [
        h("div", { class: "row" }, [
          h("h3", { class: "grow" }, [t.cols.net]),
          h("span", { class: "small" }, [
            `↓ ${fmtRate(slot.rx)}  ↑ ${fmtRate(slot.tx)}`,
          ]),
        ]),
        wave(
          slot.rxSeries,
          96,
          zoom([...slot.rxSeries, ...slot.txSeries], 1),
          "ok",
          slot.txSeries
        ),
      ]),
      h("section", {}, [
        h("h3", {}, [t.disks]),
        ...(stats?.disks ?? []).map((disk) => {
          const pct = disk.total ? (disk.used / disk.total) * 100 : 0
          return h("div", { class: "disk" }, [
            h("div", { class: "row" }, [
              h("span", { class: "grow truncate" }, [disk.mount]),
              h("span", { class: `small tone-${tone(pct)}` }, [
                `${fmtPct(pct)} · ${fmtBytes(disk.used)} / ${fmtBytes(disk.total)}`,
              ]),
            ]),
            h("div", { class: `bar tone-${tone(pct)}` }, [
              h("span", { style: `width:${Math.min(pct, 100)}%` }),
            ]),
          ])
        }),
      ]),
    ]),
    h("div", { class: "actions" }, [
      h(
        "button",
        { class: "outline", onclick: () => void api.openTerminal(device.id) },
        [t.terminal]
      ),
      device.local
        ? null
        : h(
            "button",
            { class: "outline", onclick: () => void api.setupKey(device.id) },
            [t.setupKey]
          ),
    ]),
  ])
}

function render() {
  const app = /** @type {HTMLElement} */ (document.getElementById("app"))
  app.replaceChildren(renderOverview())
}

function syncVisibility() {
  const box = document.documentElement.getBoundingClientRect()
  // 切到别的阅读区 tab 时 iframe 还挂着，只是尺寸变成 0；document.hidden 不会变。
  const shown = !document.hidden && box.width > 0 && box.height > 0
  if (shown === pageVisible) return
  pageVisible = shown
  if (!shown) {
    pause()
    if (modeTimer) clearTimeout(modeTimer)
    return
  }
  resume()
  watchMode()
}

new ResizeObserver(syncVisibility).observe(document.documentElement)
document.addEventListener("visibilitychange", syncVisibility)
syncVisibility()

api.onChange(() => void load())
api.onSelect((id) => void show(id))
async function load() {
  const listed = await api.list()
  devices = listed.devices
  syncPolls()
  render()
}
await readMode()
await load()
watchMode()
