# 检查与上报

Berth 不正常、变慢，或界面看着、点着不对时先查再动手，免得重启后现场没了。工具是 `berth_doctor`，命令行是 `berth doctor`；都只读，不会拉起或修改任何东西。

| 现象 | 用 |
| --- | --- |
| 工具连不上、启动失败、设备不通、不知道哪里坏了 | `check`（`berth doctor`） |
| 某次点击或某个命令慢、失败，或知道大概什么时候 | `trace`（`berth doctor --trace`） |
| 现在正卡着、文件变了不刷新、设备一直连不上 | `state`（`berth doctor --state`），趁现象还在 |
| 界面显示不对 | `check`，看窗口、截图和最近操作 |
| Berth 正常，是某个 Agent 没做对 | `check` 里拿它的会话 id，再用 `berth_sessions` 的 `open`（见 `sessions.md`） |

- 用户刚遇到就查：最近操作只留 10 分钟，刷新页面就没了。
- 本机另一个 Berth（如开发版）用 `gui` 填它的控制 socket，命令行是 `berth --gui <socket> doctor`。Linux 上开发版在 `$XDG_RUNTIME_DIR/berth-dev/gui`。
- 查完说清楚哪一项有问题、影响什么。用户自己能解决的（插件缺文件、版本不一致、设备离线）直接告诉怎么做；要改用户的文件先问；像是 Berth 自己的问题，问要不要上报。
- 没有记录能说明原因时直说，不要按时间接近猜。

## check：哪里坏了

`!` 是要处理的，`~` 是警告，`-` 是现状。

- `logs` 只列最近一天的报错，同类合并计数。要看某条前后发生了什么，把它后面的时间填进 `trace` 的 `at`。
- `running Agents`：每个在跑的 Agent 在哪个终端、用哪个会话、哪些 Berth 工具失败过。写着 Berth tools 是更新前的，就让用户重开那个 Agent，不用重装 Berth。

## trace：一次慢或失败

比自己翻日志拼时间准。知道编号就用编号查，那是这次调用的全部记录；不填 `find` 时列最近一天慢的、失败的和警告。查某台设备的断线与慢命令，`find` 填它的名字或地址。

每条命令写明用了多久、`[调用编号 from 来源]`，下面是：

- `time`：慢在哪一段。`on the way or queued` 大，是网络、中转，或在宿主里排队。
- `host steps`：宿主里做了什么。程序名是外部程序，`http <主机>` 是网络请求，`database folder` 是等数据库，`device` 是等另一台设备，`mesh hub` 是等组网服务器，`文件:行` 是派发那件事的代码。加起来远小于 `host`，说明在等没有记录的东西（多半是锁），读那条命令的代码。
- `+…ms`：执行期间写的日志和它的代码位置。

容易看错的：

- 同一时刻有 `[runtime] stalled`，是整个宿主没响应，别的慢都是它连累的；它写着各线程停在哪。
- 线路 `drop close 1006` 不等于网络断了。紧接着有 `hedge won … old=dropped`，是页面觉得线路卡、自己换了一条，旧的被宿主关掉；要查的是之前为什么卡。
- 命令排在点击后面，只说明它在点击之后开始，也可能是定时刷新。1 秒内的命令只有用户眼前那个页面最近 10 分钟的。

## state：此刻在做什么

- `commands running`：等得最久的在前，`now` 是卡在哪一步。隔几秒再查，同一个编号还在、`now` 没变，就是卡住了。
- `watching projects`：带 `!` 的说明这个项目为什么不刷新；`directories` 接近后面的上限，新目录就监听不上。
- `pages`、`other devices`：谁连着、断了多久、延迟和路径。
- `inside`：数据库连接 `0 idle` 且已到上限，新命令都在等它；`threads` 是各线程停在哪。
- 某一块写 `not available: its lock was held…`，问题就在那一块。整个不回答，就是宿主卡死了，用 `trace` 找 `[runtime] stalled`。

## 界面问题

先看文字，再看图：

1. `sidebar: … | main: … | right panel: …`：同时看得见的都列着，`(focused)` 是焦点。用户说的页面常常不是焦点那个。
2. `last 10 minutes`：找到用户说的那次点击，看它后面有没有失败（`FAILED`）、没返回（`STILL RUNNING`）、慢的命令或 `error`；1 秒内顺利完成的不列。点到的不是控件而是 `<div …>`，说明点偏了或被别的元素挡住。这里只记控件名和命令名，不记输入的内容。
3. 打开 `screenshot` 的图片，对照用户说的样子。看不到那个现象，就请用户把窗口停在那个画面再查一次。

改完让界面停在同一个画面再查一次，与前一张截图对比；最近 10 张都还在。截图里有用户的内容，只在本机看，不要发出去，也不要放进上报。

## 改 Berth 自己的代码

日常问题（正式版和开发版）都用上面的检查。开发版的结果里有 `source code of this Berth`，读和改都在那个目录，不要用当前目录猜。在开发版里改 Berth 的界面代码时，另有两样现成的：

- 报错与源码位置：Next 开发服务器自带的 MCP，`http://127.0.0.1:3000/_next/mcp`，用 `get_errors`、`get_page_metadata`。
- 截图、元素尺寸与样式、控制台、网络：Chrome DevTools MCP。桌面端要由用户带着 `BERTH_DEBUG_PORT=<端口>` 启动，再用 `npx -y chrome-devtools-mcp@latest --browser-url=http://127.0.0.1:<端口> --no-usage-statistics --no-performance-crux` 连上。先 `list_pages` 拿 `pageId`；尺寸用 `evaluate_script` 取 `getBoundingClientRect()`，样式用 `get_css_styles`。控制台只有连上之后的消息，之前的看 `berth doctor` 的日志。

## 上报

`berth_doctor` 的 `action: "report"`，参数 `title`、`problem`（现象）、`steps`（怎么复现）、`expected`。

- 标题写具体现象，不写「有 bug」；步骤写到别人照着能重现。
- 正文里不带对话、文件内容、公司或项目的名字。密钥、用户名、路径、设备名、地址会自动去掉，但业务内容只有你能判断。
- 返回的是草稿，还没提交。先给用户看草稿和相似的已有问题；同一个问题可以改成在原问题下补充。
- 用户同意后就替用户交：本机登录了 `gh` 时按返回里的命令提交，并给出链接；没有时已经打开了填好的页面，由用户提交或让你点。页面上被截断时，按提示用 `berth_browser` 把全文填进去。
- 用户一开始就明确说「直接提交」，也算同意；草稿里有拿不准的隐私内容时仍先问。
