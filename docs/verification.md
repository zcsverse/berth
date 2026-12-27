# 检查与验证参考

> 本文是 `AGENTS.md` 的配套参考。**核心纪律写在 `AGENTS.md` 红线里**，
> 本文只提供命令细节与原理说明。
>
> 本文所有命令都是**按需执行**，不是每次任务的必跑清单。

---

## 核心判据：快 vs 慢

允许与禁止的分界不是「测试 vs 格式检查」，而是**单次执行的耗时与内存开销**。

| ✅ 允许（快、省内存） | ❌ 禁止（慢、易 OOM） |
|---|---|
| 单文件 / 单目录 Vitest | 全量 `pnpm test` |
| 目标文件 `eslint` / `prettier` | 全仓库 `pnpm lint` |
| `git diff --check`、只读探查 | `pnpm build`（静态导出） |
| 小 crate 的过滤测试（`-p berth-cli` 等） | 对 workspace 跑任何 `cargo check\|test\|build`（过滤名不减少编译量） |
| 读 dev 终端输出判断编译结果 | 与 dev 编译、或彼此**并行**跑 cargo / 全项目 `tsc` |
| — | `pnpm electron:build:linux` |

**dev 进程归用户**：`pnpm dev` + `pnpm electron:start` 由用户常驻；Agent 复用它的编译结果与运行时，
不另起、不杀，也不用 `cargo build` 代替。

### 用 dev 终端验证 Rust 编译（首选，零额外内存）

`electron:start` 监听 `src-tauri/`，保存后增量编译 `berth-desktop-host` 并热替换。改完 Rust 后：

```bash
berth terminal ls                                  # 找到跑 electron:start 的终端，如 berth-dev:1
berth terminal capture -t berth-dev:1 --lines 60   # 看最新输出：error[...] 还是编译完成、宿主已替换
```

---

## 试合并：worktree 分支在 dev 实例里验证（`scripts/dev-trial`）

多个 Agent 各占一个 worktree 并行开发时，**只有主 checkout（用户跑 dev 的那份）编译和运行**。
worktree 没有 `node_modules` / `target`，也不该有：cargo 用全局共享的 `~/.cargo/target-shared`，
worktree 里跑 cargo 会和 dev 抢构建锁、互相覆盖产物。

worktree 里允许：`git diff --check`、纯 Python 的 pytest，以及小 crate 检查
`scripts/dev-trial cargo check -p <crate>` / `scripts/dev-trial cargo test -p <crate> <过滤>`
（berth-cli、berth-project-core、berth-tool-core 等）。它全局串行（`berth lock build`），并用**独立 target 目录**
（`~/.cache/berth-worktree-target`）：直接 `cargo` 会和 dev 共用 `target-shared`，两边环境变量不同，
build script 互相判过期，dev 实例被迫全量重编（2026-10-04 实测）。
禁止：对 workspace 的任何 cargo、pnpm install / build / vitest / tsc、`scripts/init-worktree.sh`。

验证流程（每个步骤 S<n> 一次，不攒到整个任务做完）：

```bash
git rebase $(scripts/dev-trial base)   # 只 rebase 到稳定基线；试合并进行中 dev 的 HEAD 是未确认的合并提交
scripts/dev-trial start <分支>          # 排队拿全局锁 → merge --no-ff 进 dev → 有 CLI 改动则构建 sidecar → 等 GUI 重编
#   在 dev 实例里验证：`berth doctor --state` / `--trace`、dev 版 CLI、主 checkout 里的单文件 vitest
scripts/dev-trial berth <参数...>       # 调 dev 实例的 CLI（自动清掉继承自正式版的 BERTH_* 环境）
scripts/dev-trial keep <分支>           # 通过：保留合并，释放锁，向用户汇报等验收
scripts/dev-trial rollback <分支>       # 失败：reset --keep 回到合并前（分支提交不丢），回 worktree 修
scripts/dev-trial status                # 当前试合并状态
```

- 同一时刻只有一个试合并；`start` 会排队，30 分钟（`DEV_TRIAL_TIMEOUT`）内不 keep 自动回退。
- 合并失败（与主 checkout 未提交改动重叠、或与刚合入的改动冲突）不改 dev，提示回 worktree rebase。
- CLI（`src-tauri/terminal/cli/`）改动由试合并在锁内构建，构建失败自动回退。
- **keep 之后用户验收不通过：向前修复**（补提交再试合并），不回退——其他人可能已合并在其上。
- **数据库迁移、`.berth/local` 格式迁移回退不干净**：试合并前先备份 `~/.berth-dev/` 与主项目 `.berth/local/`，并告诉用户。
- 持锁进程被强杀时锁不会自动释放：`berth lock dev-trial --release`。

---

## 快速局部检查

### 前端

```bash
# 单目录 / 单文件测试 —— 改哪测哪
pnpm vitest run src/lib/perf/
pnpm vitest run src/lib/workbench/resolve.test.ts

# 目标文件 lint —— 只查改动的文件
pnpm exec eslint src/lib/transport/index.ts

# 改动语法自检
git diff --check
```

### Rust

```bash
# 小 crate：日常可跑
../scripts/cargo-scoped test -p berth-cli <filter>

# 核心：带过滤名
../scripts/cargo-scoped test -p berth-core --lib <filter>
```

会话 reader 的过滤入口是 `sessions::declarative::tests`；项目会话分页、索引和
reconcile 测试位于 `sessions::project`。测试名必须先用 `rg` 从当前源码确认，
不得从旧任务或 `docs/REMOVED.md` 复制已删除的集成测试名。

终端生命周期测试会真实创建/终止 PTY。`TerminalManager::new()` 指向用户默认
endpoint；测试须使用独立临时 socket 并关闭自己启动的 daemon。运行旧测试前先检查
其 endpoint；若仅靠环境变量隔离，就只对该测试进程设置唯一 `BERTH_TMPDIR`，
不能在共享 endpoint 上跑会创建或终止终端的测试。

---

## Rust 编译资源约束（重要，唯一完整说明）

### 触发信号

无过滤的 `cargo test -p berth-core` 长时间停在编译或链接、CPU 满载且 swap 增长 ——
**这不是死锁**，是大 crate 的 debug 编译与测试二进制链接开销，极易 OOM。
正确做法：`scripts/cargo-scoped check -p <crate>`，或带过滤名的 `test -p <crate> --lib <filter>`。

### 禁止

- 把无过滤的 `cargo test` 当日常基线
- 并行运行多个 Cargo 命令（争抢 target lock），或与 dev 自动重编、全项目 `tsc` 并行
- 并行运行 Next production build 与 Cargo link

Agent 跑 cargo 一律用 `scripts/cargo-scoped` 代替 `cargo`。
它把编译放进独立的 `berth-cargo-<pid>.scope`，并行数默认 2，可用 `CARGO_BUILD_JOBS` 覆盖；最多用 6G 内存，超了只断编译，确实不够时设 `MEMORY_MAX`。
其他吃内存的命令（隔离 Electron、直接跑编译出的程序、压力测试、坏文件样本）用 `scripts/capped <命令>`：默认最多 2G，`TIME_MAX=<秒>` 到时连子进程一起结束。
systemd-oomd 按 cgroup 整组击杀，编译留在 Agent 终端里会连对话一起被杀；
查是否发生过：`journalctl -u systemd-oomd | grep Killed`。

### 适用范围

本仓库 Linux 开发环境。CI 按其显式定义的命令执行，不受此约束。

---

## 运行时验证

- **先问宿主**：`berth doctor`（检查）、`berth doctor --state`（此刻在执行什么、监听与连接）、
  `berth doctor --trace`（按时间列出页面与宿主的一次次命令）。只读，不需要重启 dev。
- **界面**：前端可在独立浏览器里用 Playwright 打开 `http://localhost:3000`；不在用户开着的窗口里点。
- **调试协议**：启动前设 `BERTH_DEBUG_PORT=<端口>` 才开 Chrome 调试协议，只监听回环地址；由用户决定是否重启带上。
- **壳**：`node --test electron/*.test.cjs`；端到端 `pnpm test:e2e` 需要用户同意。

## 指令文件核对

全仓库只有根目录一份 `AGENTS.md`，每次会话注入。里面写了不存在的路径或符号会直接误导 agent，
改完 `AGENTS.md`、文档或删改模块后跑一遍：

```bash
# 反引号里的仓库路径都应存在，有输出就是坏路径：改指向或删句子（`src-tauri/target` 是构建产物，除外）
grep -ohE '`(src|src-tauri|electron|plugins|docs|scripts)/[^`*<{ ]+`' AGENTS.md README*.md $(ls docs/*.md docs/*/*.md | grep -vE 'REMOVED|ideas/') |
  tr -d '`' | sed 's/[:#].*//' | sort -u |
  while read p; do [ -e "$p" ] || echo "缺失: $p"; done
```

文中点名的符号（如 `openLaunchShelf`、`ensure_enabled`）用 `rg -q <符号> src src-tauri` 抽查。
只描述现状、没有「不要做什么」的句子，删掉。

## 运行时性能埋点

代码位于 `src/lib/perf/`，开发环境通过 `window.__perf` 暴露控制台接口。
自动统计经统一 Transport 发出的 IPC command：count、failures、p50、p95、max
和有界 timeline。**不记录参数、返回值或用户内容；生产环境恒定关闭。**

在 dev 窗口控制台中使用：

```js
__perf.on()             // 写入启用标记；需重载页面 才生效
__perf.status()         // 应为 { configured: true, active: true }
__perf.reset()          // 清空上一轮数据
__perf.begin("scene")   // 开始命名测量区间
// 执行一次待观察操作
__perf.end()            // 结束区间
__perf.dump()           // 返回结构化测量对象
await __perf.copy()     // 返回 JSON，并在可用时复制到剪贴板
__perf.off()            // 写入关闭标记；重载页面 后恢复原 Transport
```

**使用要点**：

- 开关变更后需由用户重载页面
- 一次只观察一个操作，测量前先 `reset()`
- `dump()` 中 scene wall-clock 表示用户等待区间；
  **并发 command 的 duration 不得相加后冒充 wall-clock**

实现与契约测试：

| 文件 | 职责 |
|------|------|
| `src/lib/perf/enabled.ts` | 开关及当前 Transport active 状态 |
| `src/lib/perf/collector.ts` | 聚合、timeline 和 scene 数据 |
| `src/lib/perf/transport-proxy.ts` | Transport IPC 自动测量装饰器 |
| `src/lib/perf/window-bridge.ts` | `window.__perf` 控制台接口 |
| `src/lib/perf/*.test.ts` | identity、resolve/reject、百分位、容量、bridge 契约测试 |

修改上述代码时的窄范围验证：

```bash
pnpm vitest run src/lib/perf/
pnpm exec eslint src/lib/perf/ src/lib/transport/index.ts
```

---

## 发布门禁（仅用户明确要求时执行）

以下命令耗时长、内存占用高，**日常迭代不跑**。仅在用户要求发布、提交完整
门禁，或局部检查确实无法覆盖风险时执行，且必须串行。

### 前端

```bash
pnpm lint              # 全仓库 eslint
pnpm test              # vitest 全跑（CI 同命令）
pnpm test:coverage     # 覆盖率 → coverage/index.html
pnpm build             # 静态导出（先同步 pdfjs 资产）
```

### Rust（在 `src-tauri/` 下）

```bash
CARGO_BUILD_JOBS=4 cargo check
CARGO_BUILD_JOBS=4 cargo clippy --all-targets --features test-utils -- -D warnings
CARGO_BUILD_JOBS=4 cargo test --no-default-features --features test-utils --lib
```

### 桌面端 E2E（真实 Electron）

改了 `electron/browser-src/`（内置浏览器的密码等功能）要跑 `pnpm build:browser` 重新生成两个随仓库提交的单文件；`electron/browser-bundles.test.cjs` 会查出漏打包。
`electron/page-snapshot-bundle.cjs` 取自 `playwright-core`（锁定精确版本）：升级后跑 `pnpm build:page-snapshot`，同一个测试会查出没重新生成。

改了读网页、按编号操作或浏览器截图（`electron/browser-page.cjs`、`browser-frames.cjs`、`browser-manager.cjs`），只跑这一份：最小的 Electron、自造网页，不用 `pnpm build`、不用宿主，几秒到二十几秒：

```bash
xvfb-run -a node --test electron/e2e/browser-page.e2e.mjs
xvfb-run -a scripts/reading-eval/run.py --mode browser   # 真实 Agent 用 berth_list / berth_browser 做网页题（先 pnpm build，会用模型额度）
```

其余用例覆盖 jsdom 测不到的一类：正式 CSP、内置浏览器 `<webview>` 的摆放与层叠、网页密码的保存与填充、网页提问（权限、登录弹窗、HTTP 登录框、外部应用、自签证书）、终端 OSC 52 接系统剪贴板、WebGL 上下文上限。
用例在 `electron/e2e/`，全部数据目录、socket、HOME 都在临时目录，不碰正式版与 dev 实例；xvfb 下跑，不弹窗、不动本机剪贴板。

```bash
pnpm build && pnpm test:e2e                      # 仓库里的 out/ + 开发态宿主（Linux，需 xvfb）
BERTH_E2E_APP=/opt/Berth/berth pnpm test:e2e     # 测已安装的正式包（发布流水线在冒烟后跑这一步）
```

### 解析器快照

输出变化时评审：

```bash
cargo insta review
INSTA_UPDATE=auto CARGO_BUILD_JOBS=4 cargo test --no-default-features --features test-utils --lib
```

> MCP companion 维护在 `../berth-mcp` 并在该仓库验证。
> GUI workspace 只检查 host 侧协议适配器。

---

## 提交前自检清单

按改动类型取用，不必全跑。

**前端改动**

- [ ] 目标文件 eslint 通过
- [ ] 相关目录 Vitest 通过
- [ ] 用户可见文本已双语（`en.json` + `zh-CN.json`）
- [ ] 未引入动态路由（静态导出限制）
- [ ] API 调用走 `lib/transport/`，无裸 `fetch` / `invoke`

**Rust 改动**

- [ ] 相关过滤测试通过
- [ ] 解析器快照已评审（如有变化）

**数据库改动**

- [ ] 迁移命名 `m{YYYYMMDD}_{NNN}_{description}.rs`
- [ ] Entity / Service 已在对应 `mod.rs` 注册
- [ ] 未修改已执行的迁移

**删除代码**

- [ ] `docs/REMOVED.md` 已登记（文件、原因、commit、恢复命令、恢复注意）

**协议 / 配置契约改动**（远程访问、设备协议、设置项、持久化格式）

- [ ] 升级路径：用 dev 实例**现有的真实设置**走一遍（`get_*` 读出来看），不只用新建的测试配置——
  旧设置缺新字段时功能会不会静默关掉；关掉的要在原位置写明缺什么，提交说明与发布说明点名
- [ ] 新旧混跑：新端 ↔ 旧端（另一台设备、已打开的旧页面、旧书签 / 主屏图标）各走一次；
  对不上时一次报清原因（如 `device.berthOutdated`），不无限重试、不刷日志
- [ ] 未知接口回 404：`/__berth/*` 等接口前缀不落到静态页兜底（200 的 HTML 会让旧客户端以为成功）
- [ ] 验证中看到的「预期内」报错也要判断体验：会不会循环重试、刷日志、让界面显示错的原因

---

## 结果判定纪律

- 只有命令**实际退出 0** 才可声称通过；不得以「应该可以」「看起来没问题」代替证据
- 必须分别列出：已通过、未运行、失败、被环境阻断的检查
- `cargo check` ≠ `cargo build`；编译成功 ≠ 打包成功 ≠ 真实桌面体验验证
- 测试失败时先保留红灯证据再最小修复；
  **不得删除、跳过、放宽断言或更新快照来「消除」失败**
- 共享工作区中已有的修改属于用户。用 `git status` / `git diff` 区分来源，
  不回滚、不覆盖、不批量格式化无关文件
