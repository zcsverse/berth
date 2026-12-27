# 插件架构（固定约定）

本文是 Berth 插件体系的根约定：插件作者与宿主实现都以它为准（上手写插件看 `docs/plugin-development.md`）。改动本文 = 改兼容性承诺，
只能按 §7 的流程进行。接口类型见 `plugins/berth-plugin.d.ts`。

## 1. 目标

- 插件下载即用：不要求用户另装解释器或运行时。
- 接口稳定：宿主内部重构不影响插件；能力只增不破。
- 改动局部：任何一次改动只落在一个命名空间或一个接入点上。

不做：运行时装 npm 依赖（页面可以在构建时把 npm 包打进 `page/`）、插件之间互相调用、插件直接访问 Tauri IPC 或宿主 React。

## 2. 永不改变的三样

### 2.1 清单骨架（`tool.json`）

```json
{
  "id": "excalidraw",
  "version": "1.2.0",
  "engines": { "berth": ">=0.37" },
  "requires": { "files": 1, "ui": 1 },
  "permissions": ["project.files"],
  "contributes": { "editor": [] }
}
```

| 键 | 含义 |
|---|---|
| `id` | `[a-z0-9][a-z0-9._-]*`，等于目录名 |
| `version` | 插件自身版本，semver |
| `engines.berth` | 要求的 Berth 版本范围（semver range） |
| `requires` | 用到的命名空间 → 主版本号 |
| `permissions` | 申请的权限（§5），安装 / 启用时展示 |
| `contributes` | 接入点 → 声明（§4） |

骨架只有这六个键，永不增删、不改含义。展示用的信息（名字、描述、图标、主页）放
`contributes.identity`。宿主忽略不认识的键；`berth tools check` 报出但不拒绝加载。

### 2.2 消息格式（JSON-RPC 2.0）

插件与宿主之间的一切往来都是一种消息：

```
请求  {"jsonrpc":"2.0","id":7,"method":"files.read","params":{...}}
回复  {"jsonrpc":"2.0","id":7,"result":{...}}
错误  {"jsonrpc":"2.0","id":7,"error":{"code":-32001,"message":"...","data":{"reason":"denied"}}}
通知  {"jsonrpc":"2.0","method":"files.changed","params":{...}}   （无 id，不回复）
```

- 方法名 = `<命名空间>.<方法>`。插件调宿主走命名空间（§3）；宿主调插件走接入点钩子（§4），
  方法名为 `<接入点>.<钩子>`，如 `agent.launch`、`editor.externalChange`。
- `params` / `result` 只用 JSON 值。二进制用 base64 字符串，字段名以 `Base64` 结尾。
- 错误 `data.reason` 是固定集合，只增不改：
  `invalid-params`、`denied`（缺权限）、`not-found`、`conflict`、`unsupported`（命名空间或版本不满足）、
  `cancelled`、`internal`。
- `berth.*` JS 对象只是这套消息的薄包装，两种运行环境（§2.4）同一份签名，全部返回 Promise。

### 2.3 版本规则

- 每个命名空间单独编主版本：`files@1`、`knowledge@1`……
- 同一主版本内只允许：新增方法、新增可选参数、新增返回字段、新增错误 reason 之外的提示信息。
  不允许：删除、改名、改语义、把可选改成必填、收窄返回值。
- 不兼容的改动只能出新主版本 `files@2`。宿主为 `files@1` 保留转换层，至少保留到之后
  两个 Berth 次版本；期间 `berth tools check` 提示迁移。
- 插件在 `requires` 里声明主版本；宿主不满足时不加载该插件，并指明哪一项不满足。
- 接入点（§4）同样只加不改；声明格式要不兼容地改，就新开一个接入点键。
- `tool.json` 里的 `version` / `schema` 是文件自身的声明与诊断信息，不与 Berth 版本绑定，也不是
  「整份文件是否可读」的总开关；宿主按能识别的字段渐进解析。

### 2.4 运行环境

| 环境 | 是什么 | 生命周期 | 可用命名空间 |
|---|---|---|---|
| 脚本 | berth-cli 内嵌 QuickJS（ES2023），包内 `.js` 模块 | 每次调用一个进程，跑完退出 | 除 `ui` 外全部 |
| 页面 | 工作区标签页 / 侧栏里的沙箱 iframe，包内 `.html` | 随标签页 | 除 `process`、`fs`、`http` 外全部 |

两种环境说同一种消息。页面的「后端」逻辑写成脚本，用 `scripts.run` 调用。

页面环境：
- 地址：桌面（Electron 经本地宿主 HTTP）与远程浏览器统一经 `/__berth/plugin/<令牌>/<id>/…` 加载，iframe 统一只给
  `allow-scripts`（不透明源，取资源不带 cookie，由地址里的专属令牌鉴权：桌面由宿主握手下发，远程由登录 session 派生；资源响应带 CORS 与
  `Referrer-Policy: no-referrer`；`localStorage` 由桥换成内存实现）。插件停用后地址即失效。
- 宿主在 html 的 `<head>` 最前注入桥脚本（`berth-plugin-api/src/page.js`），页面里的 `window.berth` 就是它；
  页面 CSP 只许加载包内资源与 data / blob（声明了 `network` 权限的插件额外放行 `img-src https:`），不许联网请求、不许再嵌 frame。页面脚本必须是包内文件，不能写内联 `<script>`
  或 `onclick=` 之类的内联事件，桥脚本靠 CSP 里它自己的哈希放行。
- 桥与宿主经 postMessage 说 §2.2 的 JSON-RPC：页面发 `page.hello`，宿主回通知 `page.init`（上下文、主题变量、语言），
  之后 `berth.ready` resolve。宿主发通知 `ui.theme`、`editor.externalChange`、`editor.drop`，调钩子 `editor.render`；
  页面发通知 `editor.change`、`ui.key`（带修饰键的按键，宿主当作自己的快捷键处理；Ctrl/⌘+S 归宿主保存）。
- 宿主实现的方法：`files.readText` / `readBase64` / `open` / `openPdf`（`openPdf` 按范围读 PDF，句柄随页面关闭；相对 files 根，权限 `project.files`；`open` 也收绝对路径，只把文件开给用户，内容不回页面）、`agent.attach`（权限 `agent`，
  放进当前 Agent 终端的输入框，没有时复制到剪贴板）、`agent.run`（权限 `agent`，每次给默认专家新开一条全局专家对话去做，不碰终端；只支持本机项目；
  进度、审批、「查看过程」在插件页底部状态条，`src/components/plugins/agent-run.tsx`）、`sessions.open`（无需权限，在工作区打开项目里的 Agent 会话，内容不回页面）、`ui.notify` / `openUrl`、`env.project`、`scripts.run`；`storage`、`data` 经接口层后端执行。

### 2.5 界面两层

插件的界面只有两种写法，按需要选，能用第 1 层就不用第 2 层：

| 层 | 插件提供 | 谁来画 | 适合 |
|---|---|---|---|
| 1. 声明式视图 | 脚本返回视图数据（§4.1） | 宿主用自己的组件 | 列表、详情、少量操作——绝大多数工具 |
| 2. 页面 | 包内 `.html`（§2.4 页面环境） | 插件自己 | 需要自绘的界面（画布、编辑器） |

第 1 层与宿主原生界面无差别（主题、快捷键、右键菜单、焦点都是宿主的），插件只依赖 §4.1
的数据格式。第 2 层宿主负责把割裂压到最低：注入宿主 CSS 变量、字体与基础样式，iframe 无边框
透明背景；主题变化经 `ui.onTheme` 推送；iframe 内按键转发给宿主快捷键；菜单、确认框、通知由
宿主画（`ui` 命名空间）。插件不进主窗口的 JS 环境（不做 Obsidian 式进程内加载）。

## 3. 命名空间

第一批（全部 @1）。方法清单以 `plugins/api/<命名空间>.schema.json` 为准，`berth-plugin.d.ts` 由它生成。

| 命名空间 | 环境 | 权限 | 内容 |
|---|---|---|---|
| `process` | 脚本 | `process` | 运行程序（交互 / 捕获输出）、`which`、pid、进程存活 |
| `fs` | 脚本 | `fs` | 本机任意路径读写（Agent 插件写会话配置用） |
| `files` | 两者 | `project.files` | 项目内文件：读、写、列、监听变化、在工作区打开 |
| `knowledge` | 两者 | `knowledge` | 知识库搜索、记想法；脚本里读写「来源」主题：`findSource` / `addSource` / `listSources` / `getSource` / `updateSource` / `deleteSource`（只认这个主题，改删带版本）；原件用 `filesDir` / `fileLink`（本机资料目录与 `berth://file/` 链接） |
| `agent` | 两者 | `agent` | 把内容作为引用交给当前 Agent（用户确认后发送） |
| `storage` | 两者 | 无 | 插件自己的数据（`$BERTH_HOME/state/<id>/`）：键值 `get` / `set` / `remove`；一条一个文件的 `entries` / `putEntry` / `removeEntry`；页面另有 `onChange` |
| `scripts` | 页面 | 无 | 运行本包脚本，拿返回值 |
| `ui` | 页面 | 无 | 主题、通知、标签标题、打开本插件的其他页面 |
| `env` | 两者 | 无 | 平台、Berth 版本、当前项目、调用方 Agent（`agent()`） |
| `data` | 脚本 | 无 | TOML 解析 / 生成（JSON 用内置 `JSON`） |
| `http` | 脚本 | `network` | 发 HTTP 请求（`fetch`、并发 `fetchAll`、竞速 `fetchFirst`，可选宿主退避重试 `retry`），拿状态、响应头与文本 |
| `editor` | 两者 | 无（`render` 要 `fs`） | `render`：请 Berth 窗口用本插件 `embed` 编辑器页面把文件渲染成图片写盘（只在 `tools run/call`，要求窗口开着） |

## 4. 接入点（`contributes`）

| 键 | 声明 | 宿主调插件的钩子 | 宿主负责 |
|---|---|---|---|
| `identity` | 名字、描述、图标、主页、标签 | — | 设置页、列表展示 |
| `agent` | 启动栏（`launchbar`）、会话格式、用量、服务商注入、登录、能力目录、首条 prompt、打断键；入口 `launch.js` | `agent.args`、`agent.launch`、`agent.isNativePlugin` | 输入校验、专家、服务商档案、能力索引、hook、终端 |
| `command` | 标题、脚本 | `command.run` | 命令面板 |
| `view` | 标题、图标、位置；`script`（第 1 层）或 `page`（第 2 层）二选一 | `view.render`（第 1 层） | 侧栏 / 标签页入口、加载与错误态、刷新、执行动作（§4.1） |
| `editor` | 后缀、页面、可选「新建」项与 `embed` | `editor.externalChange`、`editor.drop`、`editor.render` | 读写文件、保存、脏标记、外部修改、新建菜单、Markdown 嵌入（§4.2） |
| `selectionAction` | `id`、标题、图标、脚本 | 默认导出函数收 `{ text, locale }` | 划词胶囊菜单按钮、原生结果面板、复制、跳转插件设置与取消中断 |
| `install` | 程序名、路径、版本参数、更新来源；包内安装脚本 | — | 一键安装 / 更新 |
| `guide` | 包内 `usage.md` | — | `berth tools list` / `berth tools show` |
| `settings` | 声明式 `fields`（可选 `script` / `storageKey` / `actions`）与/或自定义 `page`（包内 HTML） | — | 设置 → 工具页的配置表单、自定义设置页、数据持久化（`storage.json`） |

新增接入点 = 新增一个键 + 宿主一处消费，不动已有键。

### 4.1 视图（`view`）

```json
"contributes": {
  "view": [
    {
      "id": "discover",
      "title": { "en": "Discover", "zh-CN": "发现" },
      "icon": "icon.svg",
      "location": "sidebar",
      "script": "views/discover.js"
    }
  ]
}
```

| 键 | 含义 |
|---|---|
| `id` | 包内唯一，`[a-z0-9-]+` |
| `title` | 字符串，或按语言的对象（缺当前语言取 `en`） |
| `icon` | 包内 svg / png；省略用插件图标 |
| `location` | `sidebar`：侧栏活动栏一个入口；`tab`：只能被 `open-view` 动作打开，在工作区标签页显示 |
| `script` / `page` | 二选一；`script` 是第 1 层，`page` 是第 2 层（`sidebar` 与 `tab` 都支持，页面 `ui.context` 是 `ViewContext`；侧栏页面切走时只隐藏不卸载、换项目时重载；`tab` 页面由 `open-view` 在阅读区工作区标签页打开，参数经 `context.params` 传入） |
| `new` | 可选，工作区 tab 栏「+」菜单项 `{ title, script, input? }`：运行包内脚本（默认导出函数收 `input`），脚本返回 `{ path }`（绝对路径），宿主开成 tab（在当前项目之外的文件钉成全局 tab，就地可见） |

`script` 默认导出 `render(req)`，返回下列视图之一（类型见 `berth-plugin.d.ts` `ViewResult`）：

- `req`：`{ view, params, filter, dropdown, locale, refresh }`——`params` 来自 `open-view` 动作，`filter` / `dropdown`
  是当前选中的筛选项 / 下拉项 id（没选过为 null，插件按第一个渲染），`locale` 是界面语言（`zh-CN`、`en`），插件据此
  给出文字；`refresh` 为真表示用户点了刷新，插件应绕过自己的缓存。
- `list`：`filters?`（顶栏分段）、`dropdown?`（`{ items: [{ id, title }] }`，正文顶部的下拉选择）、`note?`（下拉旁的
  一行小字，如更新时间）、`searchable?`（宿主按标题 / 副标题本地筛选）、`items`、`empty?`。
  每项 `{ id, title, subtitle?, icon?, accessories?, actions? }`：`accessories` 每个 `{ text, icon?, tooltip? }`；
  点击行执行第一个动作，带 `inline` 的动作画成行尾图标按钮（`hover` 悬停时出现、`always` 常驻），其余进行尾「…」菜单。
- `detail`：`{ title?, markdown, actions? }`，Markdown 由宿主渲染。

图标（`icon`，行尾信息与动作共用）只能取宿主的固定名字，由宿主用自己的图标画（随主题）；只增不改：
`star`、`star-filled`、`fork`、`external-link`、`copy`、`book`、`download`、`folder-input`、`link`、`send`。未知名字不画图标。

宿主按「视图 + 筛选 + 下拉」记住上次的渲染结果：切回时先显示它，同时在后台重新渲染。
- `detail`：`{ title?, markdown, actions? }`，Markdown 由宿主渲染。

动作（只增不改）：

| `type` | 字段 | 宿主行为 |
|---|---|---|
| `open-url` | `url` | 系统浏览器打开 |
| `open-view` | `view`、`params?` | 在工作区标签页打开本插件的另一个视图 |
| `script` | `script`、`input?`、`refresh?` | 运行包内脚本（默认导出函数收 `input`）；`refresh` 为真时完成后重新渲染当前视图 |
| `copy` | `text` | 复制到剪贴板 |
| `clone` | `url`、`pickDirectory?` | 用 Berth 的 Git 账号把仓库 clone 到「记住的目录/仓库名」（第一次或 `pickDirectory` 时先选目录），完成后作为项目打开 |
| `send-to-agent` | `text` | 把文字放进当前 Agent 终端的输入框（不提交）；没有 Agent 时复制到剪贴板。菜单文字由宿主给（带 Agent 名） |

每个动作还有 `title`，可选 `icon`、`inline`。脚本抛错时宿主显示错误与重试；渲染期间显示加载态；视图标题栏带刷新按钮。
未知的视图 `type` / 动作 `type` 宿主忽略并在 `tools check` 报出。

### 侧栏与当前编辑器联动

页面用 `berth.ui.setHeaderTabs(tabs, value)` 将页签交给宿主侧栏顶栏，`onHeaderTab` 收切换。
页签与 `list` 的 `filters` 每项都带 `icon`（单色图标的 data URL）时顶栏只显示图标，缺一个就整组显示文字。
侧栏通过 `berth.editor.active()` 获取同插件、同项目的当前可编辑文件，再以
`berth.editor.request(path, method, input)` 调画板 `context.onRequest`。方法与数据由插件定义，
宿主只转发；只读、隐藏 embed、不同插件或项目不参与，文件切换后旧请求拒绝，30 秒无回复超时。
画板 `context.notify()`、切换当前文件及页面挂卸触发 `berth.editor.onChange`，侧栏重读状态。
编辑内容、保存、撤销仍归画板，不以磁盘文件绕过当前编辑缓冲。

### 4.2 编辑器（`editor`）

```json
"contributes": {
  "editor": [
    {
      "id": "drawing",
      "title": { "en": "Excalidraw", "zh-CN": "Excalidraw 画板" },
      "suffixes": [".excalidraw", ".excalidraw.md"],
      "page": "page/index.html",
      "embed": true,
      "new": [{ "title": "Excalidraw drawing", "name": "drawing.excalidraw" }]
    }
  ]
}
```

| 键 | 含义 |
|---|---|
| `id` | 包内唯一，`[a-z0-9-]+` |
| `title` | 字符串或按语言的对象 |
| `suffixes` | 以 `.` 开头的文件名后缀，可多段；不分大小写。多个编辑器都匹配时后缀最长者得 |
| `page` | 包内 html；页面所在的顶层目录整个属于插件包 |
| `new` | 可选，新建文件菜单项 `{ title, name }`：在项目根建空文件 `name`（重名加序号）并打开 |
| `embed` | 可选，为真时 Markdown 里 `![[x]]` / `![](x)` 引用这类文件由页面出图（省略后缀的 `![[x]]` 按 `suffixes` 补全） |

- 文件仍是宿主的文本 tab：读写、脏标记、停笔自动保存、失焦保存、Ctrl/⌘+S、外部修改重载都由宿主做；页面经
  `berth.ui.context`（`EditorContext`）拿到 `content` / `readOnly`，改动用 `change(内容)` 交回，防抖中的改动在
  `onFlush` 里交出（宿主转发快捷键、失焦、隐藏前调用）。
- `files.*` 的根是文件所在项目，文件不在任何项目里时是文件所在目录；`context.path` 相对这个根。
- 从文件树拖进编辑器：宿主接住拖放，发 `editor.drop {name, kind, path, x, y}`（`path` 相对根，根外是绝对路径；
  `x` / `y` 是页面视口坐标）。
- `embed`：宿主为每个（插件, 编辑器, 根）开一个隐藏页面，`context.mode` 为 `"embed"`，页面在 `onRender` 里把
  `{ path, content, theme }` 渲染成图片 data URL。
- 插件停用或没装时，这些后缀按宿主自己的分类打开（文本 / Markdown）。

### 4.4 在哪台设备上运行、哪些数据共享

tool.json 的两个顶层键，都可省略：

```json
"runsOn": "current",
"sharedData": ["notebook/*", "records/*/*"]
```

**`runsOn`**：后端脚本与 `storage` 在哪台设备上。

| 值 | 在哪 | 适合 |
|---|---|---|
| `project`（默认） | 当前项目所在的设备 | 读写项目文件、用那台设备上的程序（LaTeX、GitHub CLI） |
| `current` | 正在使用的这台设备 | 与项目无关的工具（翻译、搜索、本机代理） |

- 判断只有一处：`src/lib/plugins/plugin-views.ts` 的 `runPluginBackend`，所有调用都经过它，不为单个插件另写。页面资源总从正在使用的这台加载。
- 脚本拿到的 `env.project()` 是那个项目在它自己设备上的编号与路径。`current` 插件打开远程项目时，`root` 不是这台设备上的目录，只能当标识用。
- 要去别的设备时先核对：设备离线、没装这个插件、版本与这台不同，侧栏与标签页里只显示原因，好了自动出现（`PluginGate`）；其他地方的调用以同样的文字失败。图标不因此隐藏。
- 换过 `runsOn` 的插件，以前存在其他设备上的数据留在原处，不移动、不删除。

**`sharedData`**：数据目录（`$BERTH_HOME/state/<id>/`）里哪些条目经 Hub 在各设备共享，见 `hub-light-sync.md` §9。

- 写法是「目录 + 一到多层 `*`」，匹配到的每个文件或目录各是一条，单独同步。没声明的（配置、密钥、`storage.json`）不出本机。
- 一条里只放会一起改的内容：两台设备同时改同一条，只留后改的那份。所以列表要一项一个文件，用 `storage.putEntry`，不要整份存成一个键。
- 页面用 `berth.storage.onChange` 得知别的设备、Agent 或脚本改了数据。

## 5. 权限

`process`、`fs`、`project.files`、`knowledge`、`agent`、`network`（脚本的 `http`、页面联网；默认 CSP 禁止）。
- 安装 / 启用时列给用户；新版本申请了新权限，更新时再确认一次。
- 未申请的调用一律回 `denied`。官方插件同样声明，不走后门。
- 权限名只增不改。

## 6. 代码落点

| 位置 | 内容 |
|---|---|
| `plugins/<id>/` | 官方插件源码（经插件仓库发布，`berth tools install` 安装）；页面插件的 `src/` 由 `pnpm build:plugins` 构建到 `page/` |
| `plugins/api/<命名空间>.schema.json` | 接口唯一来源：方法、参数、返回、错误 |
| `plugins/api/fixtures/<命名空间>/` | 契约样例：请求 → 回复，CI 校验 |
| `plugins/berth-plugin.d.ts` | 由 schema 生成，给插件作者补全 |
| `src-tauri/tool/berth-plugin-api/` | 宿主接口层：每个命名空间一个文件，只做「消息 ↔ Berth 内部服务」转换；脚本环境（berth-cli）与页面环境（GUI）共用 |

宿主内部重构只改接口层里对应的那一个文件；接口层之外的代码不得被插件感知。

## 7. 变更流程

| 改动 | 要做的 |
|---|---|
| 给命名空间加方法 / 可选字段 | 改 schema → 加契约样例 → 重新生成 d.ts → 接口层实现 → 本表下方变更记录加一行 |
| 新增命名空间 | 新 schema + 接口层新文件 + §3 表加一行 |
| 新增接入点 | §4 表加一行 + 宿主消费处 + `tools check` 认识它 |
| 不兼容改动 | 新主版本 schema，旧版本转换层保留（§2.3），本文记下弃用版本与移除时间 |
| 改 §2 | 不允许 |

### 变更记录

| 日期 | 改动 |
|---|---|
| 2026-12-25 | 删除 `preview` 接入点（`watch/1`）：Office 文件由内置查看器打开；已装插件里的声明会被忽略并在 `tools check` 报出。清掉早已不提供的 `devices@1` 说明 |
| 2026-10-25 | 初版：第一批命名空间 @1，接入点 identity / agent / command / view / editor / preview / extract / install / guide |
| 2026-10-26 | process@1 加 `open`（常驻程序逐行对话）；fs@1 加 `mkdir`、`readText` 的 `tailBytes`；`ProviderModel` 加 `endpoint` |
| 2026-10-31 | 页面环境落地（§2.4：`berth-plugin` 协议、桥脚本、JSON-RPC 通知与钩子）；`editor` 接入点（§4.2：`suffixes` / `page` / `new` / `embed`，钩子 `editor.externalChange` / `editor.drop` / `editor.render`）；`view.page`（第 2 层，目前只在侧栏）；`ui` 加 `openUrl`、`locale`，`EditorContext` 加 `mode` / `content` / `onFlush` / `onDrop` / `onRender`，页面加 `berth.ready` |
| 2026-11-06 | 页面环境实现 `agent.attach`（随内置「想法」提取成 `ideas` 插件） |
| 2026-11-11 | 新增脚本命名空间 `editor@1`（`render`，经 control `editor.render` 交给窗口）；`onRender` 入参加 `format`；插件包约定目录加 `skills/`，`tools show` 列出包内 skill；侧栏页面收文件树拖放（通知 `view.drop`，`ViewContext.onDrop`）；脚本 `fs.readBase64` |
| 2026-11-11 | http@1 加 `fetchAll` 与请求可选 `retry`；页面 `scripts.run` 第三参 `{ signal }`（宿主中断脚本与进行中的 http，经 `scripts.cancel`）；env@1 加 `agent()`；knowledge@1 脚本实现 `findSource` / `addSource`（berth-cli 与 GUI 都注入）；错误可带 `data`（`BerthError.data`） |
| 2026-11-24 | 开放 `view` 的 `location: "tab"` + `page`（阅读区 `PluginTabPage` 承载第 2 层页面）；`open-view` 增加可选 `tabTitle`；`PluginPageFrame` 放行剪贴板权限；声明 `network` 权限的插件页面 CSP 放行 `img-src https:` |
| 2026-11-25 | 新增 `settings` 接入点（`contributes.settings`：支持第 1 层声明式 `fields` + 可选 `script`/`actions` 与第 2 层自定义 `page`）；`plugins.json` 支持自定义插件目录（`directory`）与多插件仓库（`repositories`） |
| 2026-11-22 | 新增页面命名空间 `sessions@1`（`open`；随侧栏群组「会话」页并入 `sounding` 插件） |
| 2026-11-20 | 新增页面命名空间 `devices@1` 与权限 `devices`（随设备管理提取成 `devices` 插件；同日未发布前改定：`inspect` 只给原始结果，本机为 id 0，面板按权限认） |
| 2026-11-26 | agent@1 页面加 `run({ prompt, label? })`：交给后台专家（私聊账本），返回 `{ seq }`；默认专家本机记住，状态条里可换 |
| 2026-12-23 | `agent.run` 改为每次新开一条全局专家对话，仍返回 `{ seq }`；另一台设备上的项目报错 |
| 2026-11-26 | `devices@1` 加 `stats(id)`：资源快照，错误码 `device.berthOutdated` / `device.noBerth` / `device.timeout` |
| 2026-10-30 | 界面两层（§2.5）；`view` 接入点定义第 1 层声明式视图（§4.1，`list` / `detail`，动作 `open-url` / `open-view` / `script` / `copy`；`req.locale` / `refresh` / `dropdown`；`list.dropdown` / `note`；图标名与 `inline` 动作；动作 `clone` / `send-to-agent`）；新增 `http@1` |
| 2026-12-14 | knowledge@1 加 `listSources` / `getSource` / `updateSource` / `deleteSource`：插件可列出、读取、按版本改删「来源」主题下的文章，`meta` 存插件自己的字段（如论文作者、阅读状态），其他主题的笔记不可见 |
| 2026-12-14 | knowledge@1 加 `filesDir()` / `fileLink(path, page?)`：插件把原件放进本机资料目录并生成 `berth://file/` 链接，与 `berth knowledge link` 同一实现；smart-search 存 PDF 链接时据此只下载原件 |
| 2026-12-12 | 新增 `selectionAction` 接入点（划词菜单动作，脚本返回 `{ text, copyText?, meta?, openSettings? }` 由宿主原生面板渲染）；`http@1` 加 `fetchFirst`（并发发出、首个 2xx 立即返回）；内置划词翻译提取为 `translate` 插件 |

## 8. 与现状的迁移

- `extensions["org.berth.<点>"]` → `contributes.<点>`，字段不变；`revision` → `version`。
  两种写法都认（`berth-tool-core::manifest::normalize` 加载时归一）；官方插件 2026-10-26 已改为新写法。
  `engines.berth` 不满足的插件不加载，`tools check` 与设置页显示原因。
- Python `launch.py` 与 `runtime/berth_launch.py` → `launch.js` 与 `agent.*` 钩子，`berth_launch.py`
  的逻辑并入宿主。2026-10-26 已完成，宿主不再运行 `launch.py`（`docs/REMOVED.md`）。
- 内置 Excalidraw → 官方 `excalidraw` 插件的 `editor`（第 2 层第一个用例）；2026-10-31 删除内置代码，
  Excalidraw 与字体不再进安装包（`docs/REMOVED.md`）。
- 内置「发现」（GitHub 趋势 / 星标）→ 官方 `gh` 插件的 `view`（第 1 层），平台第一个实验；2026-10-30 用户确认后
  删除内置代码（`docs/REMOVED.md`）。
- 内置设备页 → 官方 `devices` 插件，后又并回宿主（`src/components/devices/`，`devices@1` 不再提供）；2026-11-20 删除内置设备页与添加设备 / 在设备上建项目 /
  在设备上启动的对话框（`docs/REMOVED.md`）。设备连接、项目列表里的设备分组仍在宿主（状态栏设备段已删，见 `docs/REMOVED.md`）。
- 内置「想法」→ 官方 `ideas` 插件的侧栏 `view.page`；2026-11-06 删除内置代码，数据从 `.berth/knowledge/想法/` 移到
  `.berth/ideas/`（`docs/REMOVED.md`）。2026-11-26 想法并回宿主的任务：一件事一个任务文件，从「想法」走到「已完成」，侧栏「待办」统一显示；
  `ideas` 插件删除，旧数据在首次列任务时迁移；`todos` 插件去掉侧栏页面，只留数据与脚本，显示在「待办 · 今天」
  （`docs/REMOVED.md`）。
