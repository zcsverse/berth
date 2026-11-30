// @ts-check
/// <reference path="../../berth-plugin.d.ts" />
// GitHub 侧栏工作台：当前项目（PR / Issue / Actions CI）、我的（仓库 & 星标）、探索（全站搜索 & 趋势）。

const API = "private/github-sidebar.js"

const TEXT = {
  "zh-CN": {
    tabCurrent: "当前",
    tabMine: "我的",
    tabExplore: "探索",
    myRepos: "我的仓库",
    stars: "星标",
    filterLocal: "筛选仓库…",
    searchGithub: "搜索 GitHub 仓库或输入 owner/repo…",
    jumpToRepo: (/** @type {string} */ r) => `直达仓库详情：${r}`,
    searchHint: "按 Enter 搜索 GitHub 全站仓库",
    clearSearch: "清空搜索",
    searchResult: (/** @type {number} */ n) => `找到 ${n} 个仓库`,
    daily: "今日趋势",
    weekly: "本周趋势",
    monthly: "本月趋势",
    loading: "加载中…",
    retry: "重试",
    refresh: "刷新",
    openDetail: "仓库详情",
    openGithub: "GitHub",
    clone: "克隆仓库",
    copiedClone: "已复制 git clone 命令（升级 Berth 后支持一键克隆）",
    sendAgent: "发给 Agent",
    star: "加入星标",
    unstar: "取消星标",
    noProject: "当前未打开项目。可以在「探索」页搜索或直达任意 GitHub 仓库。",
    noGithubRemote: (/** @type {string} */ name) =>
      `项目「${name}」未关联 GitHub 远程仓库。`,
    goExplore: "去探索 GitHub",
    pulls: "Pull Requests",
    issues: "Issues",
    actions: "Actions CI",
    noPulls: "暂无打开的 PR",
    noIssues: "暂无打开的 Issue",
    noRuns: "暂无 Actions 记录",
    emptyMine: "暂无仓库（请确认已登录 `gh auth login`）。",
    emptyStars: "还没有星标仓库。",
    emptySearch: "没有找到匹配的仓库。",
    emptyTrending: "暂时没有趋势仓库。",
    privateTag: "私有",
    draftTag: "草稿",
    updated: (/** @type {number} */ min) =>
      min < 1
        ? "刚刚更新"
        : min < 60
          ? `${min} 分钟前更新`
          : `${Math.floor(min / 60)} 小时前更新`,
    relMin: (/** @type {number} */ n) => `${n}m`,
    relHour: (/** @type {number} */ n) => `${n}h`,
    relDay: (/** @type {number} */ n) => `${n}d`,
  },
  en: {
    tabCurrent: "Repo",
    tabMine: "Mine",
    tabExplore: "Explore",
    myRepos: "My Repos",
    stars: "Stars",
    filterLocal: "Filter repositories…",
    searchGithub: "Search GitHub or type owner/repo…",
    jumpToRepo: (/** @type {string} */ r) => `Open repository: ${r}`,
    searchHint: "Press Enter to search GitHub",
    clearSearch: "Clear",
    searchResult: (/** @type {number} */ n) => `${n} results`,
    daily: "Trending today",
    weekly: "This week",
    monthly: "This month",
    loading: "Loading…",
    retry: "Retry",
    refresh: "Refresh",
    openDetail: "Details",
    openGithub: "GitHub",
    clone: "Clone",
    copiedClone: "Copied git clone command (update Berth for one-click clone)",
    sendAgent: "Send to Agent",
    star: "Star",
    unstar: "Unstar",
    noProject:
      "No project open. Use Explore to search or open any GitHub repository.",
    noGithubRemote: (/** @type {string} */ name) =>
      `Project “${name}” has no GitHub remote.`,
    goExplore: "Explore GitHub",
    pulls: "Pull Requests",
    issues: "Issues",
    actions: "Actions CI",
    noPulls: "No open pull requests",
    noIssues: "No open issues",
    noRuns: "No recent workflow runs",
    emptyMine: "No repositories found (check `gh auth login`).",
    emptyStars: "No starred repositories yet.",
    emptySearch: "No repositories matched your search.",
    emptyTrending: "No trending repositories right now.",
    privateTag: "Private",
    draftTag: "Draft",
    updated: (/** @type {number} */ min) =>
      min < 1
        ? "Updated just now"
        : min < 60
          ? `Updated ${min}m ago`
          : `Updated ${Math.floor(min / 60)}h ago`,
    relMin: (/** @type {number} */ n) => `${n}m`,
    relHour: (/** @type {number} */ n) => `${n}h`,
    relDay: (/** @type {number} */ n) => `${n}d`,
  },
}

const LANG_COLORS = /** @type {Record<string, string>} */ ({
  TypeScript: "#3178c6",
  JavaScript: "#f1e05a",
  Rust: "#dea584",
  Python: "#3572a5",
  Go: "#00add8",
  Java: "#b07219",
  "C++": "#f34b7d",
  C: "#555555",
  "C#": "#178600",
  Swift: "#f05138",
  Kotlin: "#a97bff",
  Ruby: "#701516",
  PHP: "#4f5d95",
  Shell: "#89e051",
  HTML: "#e34c26",
  CSS: "#563d7c",
  Vue: "#41b883",
  Svelte: "#ff3e00",
})

/** @param {string} name */
function langColor(name) {
  if (LANG_COLORS[name]) return LANG_COLORS[name]
  let hash = 0
  for (let i = 0; i < name.length; i++) {
    hash = (hash * 31 + name.charCodeAt(i)) >>> 0
  }
  return `hsl(${hash % 360} 55% 52%)`
}

const SVG_NS = "http://www.w3.org/2000/svg"
const ICONS = /** @type {Record<string, string[]>} */ ({
  refresh: ["M21 12a9 9 0 1 1-2.64-6.36", "M21 3v6h-6"],
  search: ["M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16Z", "m21 21-4.3-4.3"],
  star: [
    "M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z",
  ],
  fork: [
    "M6 3v12",
    "M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6z",
    "M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6z",
    "M18 9a9 9 0 0 1-9 9",
  ],
  download: [
    "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4",
    "m7 10 5 5 5-5",
    "M12 15V3",
  ],
  send: ["m22 2-7 20-4-9-9-4Z", "M22 2 11 13"],
  external: [
    "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6",
    "M15 3h6v6",
    "M10 14 21 3",
  ],
  book: ["M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20"],
  pr: [
    "M18 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6z",
    "M6 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6z",
    "M13 6h3a2 2 0 0 1 2 2v7",
    "M6 9v12",
  ],
  issue: ["M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z", "M12 8v4", "M12 16h.01"],
  play: ["M6 3l14 9-14 9V3z"],
  branch: [
    "M6 3v12",
    "M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6z",
    "M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6z",
    "M18 9a9 9 0 0 1-9 9",
  ],
  x: ["M18 6 6 18", "m6 6 12 12"],
})

/**
 * @param {keyof typeof ICONS} name
 * @param {number} [size]
 * @param {boolean} [filled]
 */
function svgIcon(name, size = 13, filled = false) {
  const svg = document.createElementNS(SVG_NS, "svg")
  svg.setAttribute("width", String(size))
  svg.setAttribute("height", String(size))
  svg.setAttribute("viewBox", "0 0 24 24")
  svg.setAttribute("fill", filled ? "currentColor" : "none")
  svg.setAttribute("stroke", "currentColor")
  svg.setAttribute("stroke-width", "1.8")
  svg.setAttribute("stroke-linecap", "round")
  svg.setAttribute("stroke-linejoin", "round")
  svg.setAttribute("aria-hidden", "true")
  for (const d of ICONS[name] ?? []) {
    const p = document.createElementNS(SVG_NS, "path")
    p.setAttribute("d", d)
    svg.append(p)
  }
  return svg
}

/**
 * @param {string} tag
 * @param {Record<string, any>} [props]
 * @param {(Node | string | null | false | undefined)[]} [children]
 */
function h(tag, props = {}, children = []) {
  const el = document.createElement(tag)
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith("on") && typeof value === "function") {
      el.addEventListener(key.slice(2), value)
    } else if (value === true) {
      el.setAttribute(key, "")
    } else if (value !== false && value != null) {
      el.setAttribute(key, String(value))
    }
  }
  for (const child of children) {
    if (child != null && child !== false) el.append(child)
  }
  return el
}

/** @param {number} n */
function compact(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}

/** @param {string} iso @param {typeof TEXT.en} t */
function shortAge(iso, t) {
  if (!iso) return ""
  const ms = Date.now() - Date.parse(iso)
  if (!Number.isFinite(ms)) return ""
  const mins = Math.max(1, Math.floor(ms / 60_000))
  if (mins < 60) return t.relMin(mins)
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return t.relHour(hrs)
  return t.relDay(Math.floor(hrs / 24))
}

await berth.ready
const t = berth.ui.locale.startsWith("zh") ? TEXT["zh-CN"] : TEXT.en
const app = /** @type {HTMLElement} */ (document.getElementById("app"))

const model = {
  /** @type {"current" | "mine" | "explore"} */
  tab: "current",
  /** @type {"repos" | "stars"} */
  mineKind: "repos",
  mineFilter: "",
  exploreInput: "",
  exploreQuery: "",
  /** @type {"daily" | "weekly" | "monthly"} */
  range: "daily",
  /** @type {Record<string, boolean>} */
  collapsed: { pulls: false, issues: false, actions: false },
  current: { loading: false, error: "", data: /** @type {any} */ (null) },
  repos: { loading: false, error: "", data: /** @type {any} */ (null) },
  stars: { loading: false, error: "", data: /** @type {any} */ (null) },
  trending: { loading: false, error: "", data: /** @type {any} */ (null) },
  search: { loading: false, error: "", data: /** @type {any} */ (null) },
  /** 正在加星/取消星标的仓库名集合 */
  starring: new Set(),
}

const headerTabs = [
  { id: "current", label: t.tabCurrent },
  { id: "mine", label: t.tabMine },
  { id: "explore", label: t.tabExplore },
]

berth.ui.onHeaderTab((id) => {
  if (id === "current" || id === "mine" || id === "explore") {
    model.tab = id
    ensureTabLoaded()
    render()
  }
})
void berth.ui.setHeaderTabs(headerTabs, "current").catch(() => {})

/** @param {string} text */
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const area = document.createElement("textarea")
    area.value = text
    area.readOnly = true
    area.style.position = "fixed"
    area.style.left = "-9999px"
    document.body.append(area)
    try {
      area.select()
      return document.execCommand("copy")
    } finally {
      area.remove()
    }
  }
}

/** @param {string} fullName */
function openRepoView(fullName) {
  if (typeof berth.ui.openView === "function") {
    void berth.ui
      .openView("repo", { repo: fullName }, fullName)
      .catch((err) =>
        berth.ui.notify(
          err instanceof Error ? err.message : String(err),
          "error"
        )
      )
    return
  }
  // 0.39.1 旧版宿主尚未提供 ui.openView，降级为在浏览器打开 GitHub 仓库页
  void berth.ui
    .openUrl(`https://github.com/${fullName}`)
    .catch((err) =>
      berth.ui.notify(err instanceof Error ? err.message : String(err), "error")
    )
}

/** @param {string} fullName */
function cloneRepository(fullName) {
  const cloneUrl = `https://github.com/${fullName}.git`
  if (typeof berth.ui.cloneRepo === "function") {
    void berth.ui
      .cloneRepo(cloneUrl)
      .catch((err) =>
        berth.ui.notify(
          err instanceof Error ? err.message : String(err),
          "error"
        )
      )
    return
  }
  // 0.39.1 旧版宿主尚未提供 ui.cloneRepo，降级为复制 git clone 命令
  void copyText(`git clone ${cloneUrl}`).then((ok) => {
    if (ok) void berth.ui.notify(t.copiedClone, "info")
  })
}

/** @param {any} repo */
function sendRepoToAgent(repo) {
  const url = `https://github.com/${repo.full_name}`
  const desc = repo.description?.replace(/\s+/g, " ").trim()
  void berth.agent
    .attach({
      label: repo.full_name,
      text: `${repo.full_name} (${url})${desc ? ` — ${desc}` : ""} `,
    })
    .catch((err) =>
      berth.ui.notify(err instanceof Error ? err.message : String(err), "error")
    )
}

/** @param {any} repo */
async function toggleStar(repo) {
  if (repo.starred === null || model.starring.has(repo.full_name)) return
  model.starring.add(repo.full_name)
  render()
  try {
    const nextStar = !repo.starred
    await berth.scripts.run("views/star.js", {
      repo: {
        full_name: repo.full_name,
        description: repo.description,
        stars: repo.stars,
        forks: repo.forks,
        language: repo.language,
      },
      star: nextStar,
    })
    const delta = nextStar ? 1 : -1
    /** @param {any[]} list */
    const patch = (list) => {
      for (const item of list) {
        if (item.full_name === repo.full_name) {
          item.starred = nextStar
          if (item.stars != null) item.stars = Math.max(0, item.stars + delta)
        }
      }
    }
    if (model.trending.data?.repos) patch(model.trending.data.repos)
    if (model.search.data?.repos) patch(model.search.data.repos)
    if (model.stars.data?.repos) {
      if (nextStar) {
        model.stars.data.repos = [
          { ...repo, starred: true },
          ...model.stars.data.repos.filter(
            (/** @type {any} */ r) => r.full_name !== repo.full_name
          ),
        ]
      } else {
        model.stars.data.repos = model.stars.data.repos.filter(
          (/** @type {any} */ r) => r.full_name !== repo.full_name
        )
      }
    }
  } catch (err) {
    await berth.ui.notify(
      err instanceof Error ? err.message : String(err),
      "error"
    )
  } finally {
    model.starring.delete(repo.full_name)
    render()
  }
}

async function loadCurrent() {
  if (model.current.loading) return
  model.current.loading = true
  model.current.error = ""
  render()
  try {
    model.current.data = await berth.scripts.run(API, { action: "current" })
  } catch (err) {
    model.current.error = err instanceof Error ? err.message : String(err)
  } finally {
    model.current.loading = false
    render()
  }
}

async function loadMine(refresh = false) {
  const bucket = model.mineKind === "repos" ? model.repos : model.stars
  if (bucket.loading) return
  bucket.loading = true
  bucket.error = ""
  render()
  try {
    bucket.data = await berth.scripts.run(API, {
      action: model.mineKind === "repos" ? "myRepos" : "stars",
      refresh,
    })
  } catch (err) {
    bucket.error = err instanceof Error ? err.message : String(err)
  } finally {
    bucket.loading = false
    render()
  }
}

async function loadTrending(refresh = false) {
  if (model.trending.loading) return
  model.trending.loading = true
  model.trending.error = ""
  render()
  try {
    model.trending.data = await berth.scripts.run(API, {
      action: "trending",
      range: model.range,
      refresh,
    })
  } catch (err) {
    model.trending.error = err instanceof Error ? err.message : String(err)
  } finally {
    model.trending.loading = false
    render()
  }
}

async function runSearch(/** @type {string} */ query) {
  const q = query.trim()
  model.exploreQuery = q
  if (!q) {
    model.search.data = null
    model.search.error = ""
    render()
    return
  }
  model.search.loading = true
  model.search.error = ""
  render()
  try {
    model.search.data = await berth.scripts.run(API, {
      action: "search",
      query: q,
    })
  } catch (err) {
    model.search.error = err instanceof Error ? err.message : String(err)
  } finally {
    model.search.loading = false
    render()
  }
}

function ensureTabLoaded() {
  if (
    model.tab === "current" &&
    !model.current.data &&
    !model.current.loading
  ) {
    void loadCurrent()
  } else if (model.tab === "mine") {
    const bucket = model.mineKind === "repos" ? model.repos : model.stars
    if (!bucket.data && !bucket.loading) void loadMine(false)
  } else if (
    model.tab === "explore" &&
    !model.exploreQuery &&
    !model.trending.data &&
    !model.trending.loading
  ) {
    void loadTrending(false)
  }
}

/**
 * 通用仓库列表行。
 * @param {any} repo
 */
function repoRow(repo) {
  const isStarred = repo.starred === true
  const busyStar = model.starring.has(repo.full_name)

  return h(
    "li",
    {
      class: "list-row",
      onclick: () => openRepoView(repo.full_name),
    },
    [
      h("div", { class: "row-top" }, [
        h("span", { class: "row-title", title: repo.full_name }, [
          repo.full_name,
        ]),
        repo.private ? h("span", { class: "badge" }, [t.privateTag]) : null,
        h(
          "div",
          {
            class: "row-actions",
            onclick: (/** @type {Event} */ e) => e.stopPropagation(),
          },
          [
            h(
              "button",
              {
                type: "button",
                class: "icon-btn hover-only",
                title: t.clone,
                "aria-label": t.clone,
                onclick: () => cloneRepository(repo.full_name),
              },
              [svgIcon("download", 13)]
            ),
            h(
              "button",
              {
                type: "button",
                class: "icon-btn hover-only",
                title: t.sendAgent,
                "aria-label": t.sendAgent,
                onclick: () => sendRepoToAgent(repo),
              },
              [svgIcon("send", 13)]
            ),
            repo.starred !== null
              ? h(
                  "button",
                  {
                    type: "button",
                    class: isStarred
                      ? "icon-btn starred"
                      : "icon-btn hover-only",
                    title: isStarred ? t.unstar : t.star,
                    "aria-label": isStarred ? t.unstar : t.star,
                    disabled: busyStar,
                    onclick: () => void toggleStar(repo),
                  },
                  [svgIcon("star", 13, isStarred)]
                )
              : null,
          ]
        ),
      ]),
      repo.description
        ? h("p", { class: "row-desc" }, [repo.description])
        : null,
      h("div", { class: "row-meta" }, [
        repo.language
          ? h("span", { class: "meta-item" }, [
              h("span", {
                class: "lang-dot",
                style: `background:${langColor(repo.language)}`,
              }),
              repo.language,
            ])
          : null,
        repo.stars != null
          ? h("span", { class: "meta-item" }, [
              svgIcon("star", 11),
              compact(repo.stars),
            ])
          : null,
        repo.forks != null
          ? h("span", { class: "meta-item" }, [
              svgIcon("fork", 11),
              compact(repo.forks),
            ])
          : null,
      ]),
    ]
  )
}

/** 渲染「当前项目」页签。 */
function renderCurrentTab() {
  const { loading, error, data } = model.current
  if (loading && !data) return h("p", { class: "state" }, [t.loading])
  if (error) {
    return h("div", { class: "state error" }, [
      h("p", {}, [error]),
      h(
        "button",
        {
          type: "button",
          class: "state-btn",
          onclick: () => void loadCurrent(),
        },
        [t.retry]
      ),
    ])
  }
  if (!data) return h("p", { class: "state" }, [t.loading])
  if (!data.hasProject || !data.repo) {
    return h("div", { class: "state" }, [
      h("p", {}, [
        data.hasProject ? t.noGithubRemote(data.projectName) : t.noProject,
      ]),
      h(
        "button",
        {
          type: "button",
          class: "state-btn",
          onclick: () => {
            model.tab = "explore"
            void berth.ui.setHeaderTabs(headerTabs, "explore").catch(() => {})
            ensureTabLoaded()
            render()
          },
        },
        [t.goExplore]
      ),
    ])
  }

  const repo = data.repo
  const pulls = data.pulls ?? []
  const issues = data.issues ?? []
  const runs = data.runs ?? []

  /** @param {"pulls" | "issues" | "actions"} key @param {string} title @param {number} count @param {Node} body */
  const group = (key, title, count, body) => {
    const isCollapsed = model.collapsed[key]
    return h("section", {}, [
      h(
        "button",
        {
          type: "button",
          class: "group-head",
          onclick: () => {
            model.collapsed[key] = !isCollapsed
            render()
          },
        },
        [
          h("span", { class: "group-left" }, [isCollapsed ? "▸" : "▾", title]),
          h("span", { class: "count-badge" }, [String(count)]),
        ]
      ),
      !isCollapsed ? body : null,
    ])
  }

  /** @param {any[]} items @param {string} emptyText */
  const renderIssuesOrPrs = (items, emptyText) => {
    if (!items.length) return h("div", { class: "empty-sub" }, [emptyText])
    return h(
      "ul",
      {},
      items.map((item) =>
        h(
          "li",
          {
            class: "list-row",
            onclick: () => void berth.ui.openUrl(item.url),
          },
          [
            h("div", { class: "row-top" }, [
              h("span", { class: "row-title wrap" }, [
                `#${item.number} ${item.title}`,
              ]),
              h(
                "div",
                {
                  class: "row-actions",
                  onclick: (/** @type {Event} */ e) => e.stopPropagation(),
                },
                [
                  h(
                    "button",
                    {
                      type: "button",
                      class: "icon-btn hover-only",
                      title: t.sendAgent,
                      "aria-label": t.sendAgent,
                      onclick: () =>
                        void berth.agent.attach({
                          label: `${repo.full_name}#${item.number}`,
                          text: `${repo.full_name}#${item.number} (${item.url}) — ${item.title} `,
                        }),
                    },
                    [svgIcon("send", 13)]
                  ),
                ]
              ),
            ]),
            h("div", { class: "row-meta" }, [
              item.draft ? h("span", { class: "badge" }, [t.draftTag]) : null,
              item.author ? h("span", {}, [`@${item.author}`]) : null,
              item.updatedAt
                ? h("span", {}, [shortAge(item.updatedAt, t)])
                : null,
              ...item.labels.map((/** @type {any} */ l) =>
                h(
                  "span",
                  {
                    class: "badge",
                    style: l.color ? `border-color:#${l.color}` : undefined,
                  },
                  [l.name]
                )
              ),
            ]),
          ]
        )
      )
    )
  }

  const renderRuns = () => {
    if (!runs.length) return h("div", { class: "empty-sub" }, [t.noRuns])
    return h(
      "ul",
      {},
      runs.map((/** @type {any} */ run) => {
        const cls =
          run.status !== "completed"
            ? "pending"
            : run.conclusion === "success"
              ? "success"
              : ["failure", "timed_out", "cancelled"].includes(
                    run.conclusion ?? ""
                  )
                ? "failure"
                : ""
        return h(
          "li",
          {
            class: "list-row",
            onclick: () => void berth.ui.openUrl(run.url),
          },
          [
            h("div", { class: "row-top" }, [
              h("span", { class: `ci-dot ${cls}` }),
              h("span", { class: "row-title", title: run.title }, [run.name]),
              h(
                "div",
                {
                  class: "row-actions",
                  onclick: (/** @type {Event} */ e) => e.stopPropagation(),
                },
                [
                  h(
                    "button",
                    {
                      type: "button",
                      class: "icon-btn hover-only",
                      title: t.sendAgent,
                      "aria-label": t.sendAgent,
                      onclick: () =>
                        void berth.agent.attach({
                          label: `CI ${run.name}`,
                          text: `查看 CI 运行 ${run.name} (${run.url}，状态：${run.conclusion || run.status}，分支：${run.branch}) `,
                        }),
                    },
                    [svgIcon("send", 13)]
                  ),
                ]
              ),
            ]),
            h("div", { class: "row-meta" }, [
              run.branch ? h("span", {}, [run.branch]) : null,
              h("span", {}, [run.conclusion || run.status]),
              run.updatedAt
                ? h("span", {}, [shortAge(run.updatedAt, t)])
                : null,
            ]),
          ]
        )
      })
    )
  }

  return h("div", {}, [
    h("header", { class: "project-head" }, [
      h("div", { class: "project-title-row" }, [
        h(
          "button",
          {
            type: "button",
            class: "project-repo-btn",
            title: repo.full_name,
            onclick: () => openRepoView(repo.full_name),
          },
          [h("span", { class: "project-repo-name" }, [repo.full_name])]
        ),
        h(
          "button",
          {
            type: "button",
            class: loading ? "icon-btn spinning" : "icon-btn",
            title: t.refresh,
            "aria-label": t.refresh,
            disabled: loading,
            onclick: () => void loadCurrent(),
          },
          [svgIcon("refresh", 13)]
        ),
      ]),
      h("div", { class: "project-sub" }, [
        data.branch
          ? h("span", { class: "meta-item" }, [
              svgIcon("branch", 11),
              data.branch,
            ])
          : null,
        repo.stars != null
          ? h("span", { class: "meta-item" }, [
              svgIcon("star", 11),
              compact(repo.stars),
            ])
          : null,
        repo.forks != null
          ? h("span", { class: "meta-item" }, [
              svgIcon("fork", 11),
              compact(repo.forks),
            ])
          : null,
      ]),
      h("div", { class: "project-actions" }, [
        h(
          "button",
          {
            type: "button",
            class: "pill-btn primary",
            onclick: () => openRepoView(repo.full_name),
          },
          [svgIcon("book", 12), t.openDetail]
        ),
        h(
          "button",
          {
            type: "button",
            class: "pill-btn",
            onclick: () => void berth.ui.openUrl(repo.url),
          },
          [svgIcon("external", 12), t.openGithub]
        ),
      ]),
    ]),
    group("pulls", t.pulls, pulls.length, renderIssuesOrPrs(pulls, t.noPulls)),
    group(
      "issues",
      t.issues,
      issues.length,
      renderIssuesOrPrs(issues, t.noIssues)
    ),
    group("actions", t.actions, runs.length, renderRuns()),
  ])
}

/** 渲染「我的」页签（我的仓库 + 星标）。 */
function renderMineTab() {
  const bucket = model.mineKind === "repos" ? model.repos : model.stars
  const filterInput = /** @type {HTMLInputElement} */ (
    h("input", {
      class: "search-input",
      type: "search",
      placeholder: t.filterLocal,
      value: model.mineFilter,
      oninput: (/** @type {Event} */ e) => {
        model.mineFilter = /** @type {HTMLInputElement} */ (e.target).value
        renderMineList()
      },
    })
  )

  const wrap = h("div", {}, [
    h("div", { class: "toolbar" }, [
      h("div", { class: "segmented" }, [
        h(
          "button",
          {
            type: "button",
            class: model.mineKind === "repos" ? "seg-btn active" : "seg-btn",
            onclick: () => {
              if (model.mineKind === "repos") return
              model.mineKind = "repos"
              ensureTabLoaded()
              render()
            },
          },
          [t.myRepos]
        ),
        h(
          "button",
          {
            type: "button",
            class: model.mineKind === "stars" ? "seg-btn active" : "seg-btn",
            onclick: () => {
              if (model.mineKind === "stars") return
              model.mineKind = "stars"
              ensureTabLoaded()
              render()
            },
          },
          [t.stars]
        ),
      ]),
      h(
        "button",
        {
          type: "button",
          class: bucket.loading ? "icon-btn spinning" : "icon-btn",
          title: t.refresh,
          "aria-label": t.refresh,
          disabled: bucket.loading,
          onclick: () => void loadMine(true),
        },
        [svgIcon("refresh", 13)]
      ),
    ]),
    h("div", { class: "toolbar" }, [
      h("div", { class: "search-wrap" }, [svgIcon("search", 13), filterInput]),
    ]),
    h("div", { id: "mine-body" }),
  ])

  queueMicrotask(renderMineList)
  return wrap
}

function renderMineList() {
  const body = document.getElementById("mine-body")
  if (!body) return
  const bucket = model.mineKind === "repos" ? model.repos : model.stars
  if (bucket.loading && !bucket.data) {
    body.replaceChildren(h("p", { class: "state" }, [t.loading]))
    return
  }
  if (bucket.error) {
    body.replaceChildren(
      h("div", { class: "state error" }, [
        h("p", {}, [bucket.error]),
        h(
          "button",
          {
            type: "button",
            class: "state-btn",
            onclick: () => void loadMine(true),
          },
          [t.retry]
        ),
      ])
    )
    return
  }
  const all = bucket.data?.repos ?? []
  const needle = model.mineFilter.trim().toLowerCase()
  const visible = needle
    ? all.filter((/** @type {any} */ r) =>
        `${r.full_name} ${r.description ?? ""} ${r.language ?? ""}`
          .toLowerCase()
          .includes(needle)
      )
    : all
  if (!visible.length) {
    body.replaceChildren(
      h("p", { class: "state" }, [
        model.mineKind === "repos" ? t.emptyMine : t.emptyStars,
      ])
    )
    return
  }
  body.replaceChildren(h("ul", {}, visible.map(repoRow)))
}

/** 渲染「探索」页签（全站搜索 + 仓库直达 + GitHub 趋势）。 */
function renderExploreTab() {
  const trimmedInput = model.exploreInput.trim()
  const directRepo = /^[\w.-]+\/[\w.-]+$/.test(trimmedInput)
    ? trimmedInput
    : null

  const searchInput = /** @type {HTMLInputElement} */ (
    h("input", {
      class: "search-input",
      type: "search",
      placeholder: t.searchGithub,
      value: model.exploreInput,
      oninput: (/** @type {Event} */ e) => {
        model.exploreInput = /** @type {HTMLInputElement} */ (e.target).value
        if (!model.exploreInput.trim() && model.exploreQuery) {
          model.exploreQuery = ""
          model.search.data = null
          ensureTabLoaded()
        }
        renderDirectJump()
      },
      onkeydown: (/** @type {KeyboardEvent} */ e) => {
        if (e.key === "Enter") {
          e.preventDefault()
          void runSearch(model.exploreInput)
        }
      },
    })
  )

  const bodyNodes = []
  if (model.exploreQuery) {
    bodyNodes.push(
      h("div", { class: "subbar" }, [
        h("span", {}, [
          model.search.data
            ? t.searchResult(model.search.data.total)
            : t.loading,
        ]),
        h(
          "button",
          {
            type: "button",
            class: "pill-btn",
            onclick: () => {
              model.exploreInput = ""
              model.exploreQuery = ""
              model.search.data = null
              ensureTabLoaded()
              render()
            },
          },
          [t.clearSearch]
        ),
      ])
    )
    if (model.search.loading) {
      bodyNodes.push(h("p", { class: "state" }, [t.loading]))
    } else if (model.search.error) {
      bodyNodes.push(
        h("div", { class: "state error" }, [
          h("p", {}, [model.search.error]),
          h(
            "button",
            {
              type: "button",
              class: "state-btn",
              onclick: () => void runSearch(model.exploreQuery),
            },
            [t.retry]
          ),
        ])
      )
    } else {
      const repos = model.search.data?.repos ?? []
      bodyNodes.push(
        repos.length
          ? h("ul", {}, repos.map(repoRow))
          : h("p", { class: "state" }, [t.emptySearch])
      )
    }
  } else {
    const rangeSelect = h(
      "select",
      {
        class: "range-select",
        onchange: (/** @type {Event} */ e) => {
          model.range = /** @type {"daily" | "weekly" | "monthly"} */ (
            /** @type {HTMLSelectElement} */ (e.target).value
          )
          model.trending.data = null
          void loadTrending(false)
        },
      },
      [
        h("option", { value: "daily", selected: model.range === "daily" }, [
          t.daily,
        ]),
        h("option", { value: "weekly", selected: model.range === "weekly" }, [
          t.weekly,
        ]),
        h("option", { value: "monthly", selected: model.range === "monthly" }, [
          t.monthly,
        ]),
      ]
    )

    const updatedNote = model.trending.data?.at
      ? t.updated(Math.floor((Date.now() - model.trending.data.at) / 60_000))
      : ""

    bodyNodes.push(
      h("div", { class: "subbar" }, [rangeSelect, h("span", {}, [updatedNote])])
    )
    if (model.trending.loading && !model.trending.data) {
      bodyNodes.push(h("p", { class: "state" }, [t.loading]))
    } else if (model.trending.error) {
      bodyNodes.push(
        h("div", { class: "state error" }, [
          h("p", {}, [model.trending.error]),
          h(
            "button",
            {
              type: "button",
              class: "state-btn",
              onclick: () => void loadTrending(true),
            },
            [t.retry]
          ),
        ])
      )
    } else {
      const repos = model.trending.data?.repos ?? []
      bodyNodes.push(
        repos.length
          ? h("ul", {}, repos.map(repoRow))
          : h("p", { class: "state" }, [t.emptyTrending])
      )
    }
  }

  return h("div", {}, [
    h("div", { class: "toolbar" }, [
      h("div", { class: "search-wrap" }, [svgIcon("search", 13), searchInput]),
      h(
        "button",
        {
          type: "button",
          class:
            model.trending.loading || model.search.loading
              ? "icon-btn spinning"
              : "icon-btn",
          title: t.refresh,
          "aria-label": t.refresh,
          onclick: () =>
            model.exploreQuery
              ? void runSearch(model.exploreQuery)
              : void loadTrending(true),
        },
        [svgIcon("refresh", 13)]
      ),
    ]),
    h("div", { id: "direct-jump-slot" }, [
      directRepo
        ? h(
            "button",
            {
              type: "button",
              class: "direct-jump",
              onclick: () => openRepoView(directRepo),
            },
            [t.jumpToRepo(directRepo), "→"]
          )
        : null,
    ]),
    ...bodyNodes,
  ])
}

function renderDirectJump() {
  const slot = document.getElementById("direct-jump-slot")
  if (!slot) return
  const trimmed = model.exploreInput.trim()
  if (/^[\w.-]+\/[\w.-]+$/.test(trimmed)) {
    slot.replaceChildren(
      h(
        "button",
        {
          type: "button",
          class: "direct-jump",
          onclick: () => openRepoView(trimmed),
        },
        [t.jumpToRepo(trimmed), "→"]
      )
    )
  } else {
    slot.replaceChildren()
  }
}

function render() {
  const view =
    model.tab === "current"
      ? renderCurrentTab()
      : model.tab === "mine"
        ? renderMineTab()
        : renderExploreTab()
  app.replaceChildren(view)
}

ensureTabLoaded()
render()
