use std::collections::BTreeSet;
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use berth_project_core::runtime::{classify_session, SessionOwnership};
use berth_project_core::service::catalog::CatalogEntry;
use berth_term_ipc::{resolve_endpoint, LocalEndpoint};
use berth_term_sdk::{DiscoveredPane, SessionName, Terminal, TerminalClientBuilder};
use clap::{Parser, Subcommand};

mod attach_client;
mod daemon;
mod doctor;
mod group;
mod gui_client;
mod gui_launch;
mod guide;
mod hub;
mod knowledge;
mod mcp;
mod member;
mod mesh;
mod mesh_ops;
#[cfg(unix)]
mod node;
mod project;
mod provider_launch;
mod provider_proxy;
mod provider_run;
#[cfg(feature = "serve")]
mod remote;
mod remote_exec;
mod self_update;
#[cfg(feature = "serve")]
mod serve;
mod service;
mod session;
mod session_log;
mod shim;
mod source_capture;
#[cfg(any(target_os = "linux", test))]
mod systemd_exec;
mod todo;
mod tools;
mod workspace_terminal;
use attach_client::{attach_terminal_with_initial_bytes, connect, AttachTransition};

pub(crate) const EXIT_USER_ERROR: u8 = 2;
const EXIT_DAEMON_UNAVAILABLE: u8 = 3;
pub(crate) const EXIT_TARGET_NOT_FOUND: u8 = 4;
pub(crate) const EXIT_GUI_UNAVAILABLE: u8 = 5;
pub(crate) const EXIT_INCOMPATIBLE: u8 = 6;
pub(crate) const EXIT_REJECTED: u8 = 7;
/// 已连接后的操作/条件超时；操作可能已经开始，结果未知。
pub(crate) const EXIT_OPERATION_TIMEOUT: u8 = 8;
/// `open --timeout` 的默认值与上限（秒）。
const OPEN_TIMEOUT_DEFAULT_SECS: u64 = 30;
const OPEN_TIMEOUT_MAX_SECS: u64 = 600;

/// `berth --help`：命令按 GUI 功能分组，与 GUI 操作一一对应。
const LONG_ABOUT: &str = "\
Berth 命令行：与 GUI 同一套功能。

  查找      berth find <关键词>（空间、项目、终端、标签、设备、待办）
  空间      berth space add | main | rename | remove
  项目      berth project ls | add | init
  文件      berth open <路径>:<行号>
  终端      berth terminal ls | create | capture | send | attach | current
  待办      berth todo list | read | create | update | append-log | delete
  设置      berth provider …（模型服务商）、berth tools …（插件）
  其他      berth guide（Agent 说明）、berth doctor（诊断）

单个项目（<项目> 用 ID、名称、路径，`.` 是当前目录所在项目）：
  会话      berth project <项目> session ls | show | last
  成员      berth project <项目> member ls（检出来自 git）
  记忆      berth project <项目> knowledge search | show | save | delete | link | digest

常用：
  berth terminal ls --project codeg           列出终端
  berth terminal capture -t codeg:3           读终端输出
  berth terminal send -t codeg:3 --text ls    写入文字（再 --key Enter 回车）
  berth terminal create --project codeg       新开终端；加 --agent claude 启动 Agent
  berth terminal attach -s codeg              手机 / SSH 接入项目终端，C-b d 退出

项目可用 ID、名称（或唯一前缀）、路径指定；终端用 `项目:编号` 或 --json 输出里的 target_ref。
退出码：2 参数错误、3 终端服务不可用、4 目标不存在、5 GUI / 数据实例不可用、6 版本不兼容、
7 被拒绝、8 超时、9 工具执行失败。";

/// attach 里可用的按键；分屏、新建 / 重命名窗口已移除（由 GUI 的 Tab 组与 terminal create 负责）。
const ATTACH_KEYS: &str = "\
按键（前缀 C-b）：
  C-b d          退出 attach，终端继续运行
  C-b n / p      下一个 / 上一个终端；C-b 0-9 直接跳转
  C-b w          终端列表
  C-b [          回看历史（q 退出）；开鼠标后也可手指上滑
  鼠标           点状态栏切换终端
新开终端：在任一终端里运行 `berth terminal create --project <项目>`。";

#[derive(Debug, Parser)]
#[command(
    name = "berth",
    version,
    about = "Berth 命令行：项目 → 终端",
    long_about = LONG_ABOUT
)]
struct Cli {
    /// 选择具名 daemon socket。
    #[arg(short = 'L', global = true, conflicts_with = "socket_path")]
    socket_name: Option<OsString>,

    /// 指定 daemon socket 的完整路径。
    #[arg(short = 'S', global = true)]
    socket_path: Option<PathBuf>,

    /// 覆盖 GUI 控制 socket 地址（显式指定时不会自动启动 GUI）。
    #[arg(long, global = true)]
    gui: Option<OsString>,

    #[command(subcommand)]
    command: Command,
}

#[derive(Debug, Subcommand)]
enum Command {
    /// 节点：让另一台设备上的 Berth 经 ssh 操作本机（`ssh <本机> berth node stdio`）。
    #[command(hide = true)]
    Node {
        #[command(subcommand)]
        command: NodeCommand,
    },

    /// 透明远程工作环境命令桥接（由会话 PATH shim 调用，透传 stdin/stdout/stderr 与信号）。
    #[command(hide = true, name = "remote-exec")]
    RemoteExec(remote_exec::RemoteExecArgs),

    /// 无头宿主：在无显示器环境（服务器 / Docker）提供远程访问与设备接入，零图形依赖。
    #[cfg(feature = "serve")]
    Serve,

    /// 配置与管理 Web 远程访问（选网卡、设密码、一次性配对与已登录设备撤销）。
    #[cfg(feature = "serve")]
    Remote {
        #[command(subcommand)]
        command: remote::RemoteCommand,
    },

    /// 管理无头常驻系统服务（Linux `systemd --user` / macOS `launchd`）。
    Service {
        #[command(subcommand)]
        command: service::ServiceCommand,
    },

    /// 守望节点 Hub：运行星型控制面与受白名单保护的 iroh-relay 中继服务。
    Hub {
        #[command(subcommand)]
        command: hub::HubCommand,
    },

    /// 客户端组网：一键加入 / 退出守望节点星型网络并查看同网设备状态。
    Mesh {
        #[command(subcommand)]
        command: mesh::MeshCommand,
    },

    /// 平滑升级单二进制 `berth`（校验 SHA256，重启 `berth serve` 不杀 `berth-termd`）。
    SelfUpdate(self_update::SelfUpdateArgs),

    /// 标准 MCP Server（JSON-RPC 2.0 over stdio），供外部 Agent 调用 Berth 能力。
    Mcp {
        #[command(subcommand)]
        command: mcp::McpCommand,
    },

    /// 控制运行中 Berth 桌面端的内置通用浏览器（共享登录态 Chromium）。
    Browser {
        #[command(subcommand)]
        command: BrowserCommand,
    },

    /// 来源归档：将内置浏览器当前或指定标签页归档到知识库。
    Source {
        #[command(subcommand)]
        command: SourceCommand,
    },

    /// 查询本机 Berth GUI 控制服务。
    #[command(hide = true)]
    Gui {
        #[command(subcommand)]
        command: GuiCommand,
    },

    /// 项目：列出、添加，读取 GUI 当前文件；berth project <项目> knowledge|session|member …
    /// 操作单个项目（项目用 ID、名称、路径，`.` 是当前目录所在项目）。
    #[command(display_order = 1)]
    Project {
        #[command(subcommand)]
        command: ProjectCommand,
    },

    /// 终端：列出、新建（含启动 Agent）、读写、远程接入（用 `项目:编号` 或 target_ref 指定）。
    #[command(display_order = 3)]
    Terminal {
        /// 目标组网设备名、完整 NodeId 或唯一前缀（缺省操作本机；跨设备需 controller 权限）。
        #[arg(long, global = true)]
        device: Option<String>,
        #[command(subcommand)]
        command: TerminalCommand,
    },

    /// 文件：在 Berth GUI 里打开文件并定位到行。
    #[command(display_order = 2)]
    Open {
        /// 文件路径（相对路径按当前目录解析），可带 `:行号`。
        target: String,

        /// 显式行号，优先于 `:行号` 简写。
        #[arg(long)]
        line: Option<u32>,

        /// 等主窗口加载并定位到文件后，再报告实际结果。
        #[arg(long)]
        wait: bool,

        /// 启动加等待的总秒数，仅配合 --wait；正整数，最大 600。
        #[arg(long)]
        timeout: Option<u64>,

        /// 输出一个机器可读的 JSON 对象。
        #[arg(long)]
        json: bool,
    },

    /// 查找：空间、项目、终端、标签、设备、待办，含其他设备上的；不带关键词给概况。
    #[command(display_order = 0)]
    Find {
        /// 关键词，全部命中才算，如 `berth find macmini claude`。
        words: Vec<String>,
    },

    /// 整理空间：放进项目、设主项目、改名、移出。
    #[command(subcommand)]
    Space(SpaceCommand),

    /// 列出有 live 终端的项目（可 attach 的对象）。
    #[command(hide = true, alias = "list", alias = "list-sessions")]
    Ls,

    /// 同 `berth terminal attach`（旧入口）。
    #[command(hide = true)]
    Attach {
        #[arg(short = 's')]
        session: String,
    },

    /// 会话：项目里 Agent 会话的列表与内容（与 GUI 会话视图一致），只读。写作 `berth project <项目> session`。
    #[command(hide = true)]
    Session {
        #[command(subcommand)]
        command: SessionCommand,
    },

    /// 模型服务商（设置 → 模型服务商）：列出、存 key、在 Berth 之外用它运行命令。
    #[command(display_order = 8)]
    Provider {
        #[command(subcommand)]
        command: ProviderCommand,
    },

    /// 插件（设置 → 插件）：列出、查看、启用 / 停用、安装 / 更新 / 删除。
    #[command(display_order = 9)]
    Tools {
        #[command(subcommand)]
        command: tools::ToolsCommand,
    },

    /// 持有 termd 命名锁（wait-for -L/-U，FIFO）执行命令，用于串行合并。
    #[command(hide = true)]
    Lock {
        /// 锁名（daemon 内全局）。
        name: String,
        /// 解除一把遗留的锁（持锁进程被强杀时锁不会自动释放）。
        #[arg(long, conflicts_with = "command")]
        release: bool,
        /// 要执行的命令：`berth lock <name> -- <cmd...>`。
        #[arg(last = true, required_unless_present = "release")]
        command: Vec<String>,
    },

    /// 把 `berth` 命令安装到用户 PATH。
    #[command(hide = true)]
    InstallShim,

    /// 移除 Berth 安装的 PATH shim。
    #[command(hide = true)]
    UninstallShim,

    /// 检查安装、运行、配置、设备与日志，并看一眼窗口（截图、最近操作），只读。
    ///
    /// 用 `--gui <控制 socket>` 只看本机的另一个 Berth（如开发版）。
    #[command(display_order = 11)]
    Doctor {
        /// 检查另一台组网设备（名称或 node_id）。
        #[arg(long)]
        device: Option<String>,
        /// 只看这个时刻前后 5 分钟的日志：`14:32`（本地时间）或 RFC 3339。
        #[arg(long)]
        at: Option<String>,
        /// 不检查，只按时间列出慢或失败的命令：前面的点击、宿主里的步骤、期间的日志。
        #[arg(long, conflicts_with = "json")]
        trace: bool,
        /// 不检查，只列宿主此刻在执行的命令、监听的目录、连着的页面与设备。
        #[arg(long, conflicts_with_all = ["json", "trace", "at"])]
        state: bool,
        /// 只列含有这段文字的（命令名、控件名、设备、调用编号都行）；`--trace` 时快的命令也列。
        #[arg(long)]
        find: Option<String>,
        /// 只列至少用了这么多毫秒的命令。
        #[arg(long, requires = "trace")]
        min_ms: Option<u64>,
        /// 不看窗口。查另一台设备时由发起方带上，截图和操作记录不离开那台机器。
        #[arg(long, hide = true)]
        no_ui: bool,
        /// 输出一个机器可读的 JSON 对象。
        #[arg(long)]
        json: bool,
    },

    /// 内部命令：专家对话的后台进程（`watch`）与 Agent 的 hook（`hook <事件>`）。
    #[command(name = "group", disable_help_flag = true, hide = true)]
    Group {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true, num_args = 0..)]
        args: Vec<OsString>,
    },

    /// 项目成员：检出（main 与各 worktree，来自 git）。写作 `berth project <项目> member`。
    #[command(hide = true)]
    Member {
        #[command(subcommand)]
        command: member::MemberCommand,
    },

    /// 打印 Agent 用的 Berth 说明（命令清单 + 规则 + 主题列表）。内置部分随 CLI 发布；
    /// `~/.berth/guides/<主题>.md` 是用户补充，附在内置之后。
    #[command(display_order = 10)]
    Guide {
        /// 只看某个主题，如 `knowledge`（知识库怎么读写）；`berth guide` 末尾列出全部主题。
        topic: Option<String>,
        /// 检查用户补充里写的 berth 命令当前 CLI 能否解析；有问题退出码 1。
        #[arg(long, conflicts_with = "topic")]
        check: bool,
    },

    /// 知识库（所有设备共用一个：未入网在本机，入网后以 Hub 为准）：检索、阅读、写入、原件链接、会话摘要。写法见 `berth guide knowledge`。
    /// 写作 `berth project <项目> knowledge`。
    #[command(hide = true)]
    Knowledge {
        #[command(subcommand)]
        command: KnowledgeCommand,
    },

    /// 个人待办：列出、读、新建、修改、追加执行记录、删除。输出 JSON。
    #[command(display_order = 6)]
    Todo {
        #[command(subcommand)]
        command: todo::TodoCommand,
    },
}

#[derive(Debug, Subcommand)]
enum KnowledgeCommand {
    /// 检索文章：标题、目录、摘要、已缓存正文。每条只给目录、标题和摘要（文本输出 ≤ 2 KB）。
    Search {
        /// 检索词。
        #[arg(required = true)]
        query: Vec<String>,
        /// 只看这个目录（含子目录）。
        #[arg(long = "type")]
        note_type: Option<String>,
        /// 最多几条。
        #[arg(long, default_value_t = 10)]
        limit: usize,
        /// 输出一个机器可读的 JSON 对象。
        #[arg(long)]
        json: bool,
    },
    /// 读一篇文章：按标题，打印正文。
    Show {
        /// 标题或别名。
        #[arg(required = true)]
        name: Vec<String>,
        /// 只打印链接关系，不打印正文。
        #[arg(long)]
        links: bool,
        /// 输出一个机器可读的 JSON 对象。
        #[arg(long)]
        json: bool,
    },
    /// 从标准输入读取 Markdown，新增或按版本更新。
    Save {
        #[arg(long)]
        title: String,
        #[arg(long, requires = "base_rev")]
        id: Option<String>,
        #[arg(long, requires = "id")]
        base_rev: Option<u64>,
        /// 所在目录，`/` 分层（如 `设计/同步`），不存在即新建；修改时不给则保留原目录，给空串移出目录。
        #[arg(long)]
        folder: Option<String>,
    },
    /// 给资料目录（`$BERTH_HOME/knowledge-files`）里的原件生成知识库链接，写在文章文末。
    Link {
        /// 资料目录内的文件：绝对路径，或相对当前目录。
        path: std::path::PathBuf,
        /// 指向第几页（PDF）。
        #[arg(long)]
        page: Option<u32>,
    },
    /// 按 id 和已读版本删除。
    Delete {
        #[arg(long)]
        id: String,
        #[arg(long)]
        base_rev: u64,
    },
    /// 会话摘要：本项目（含 worktree）在 `--since` 之后的 Agent 会话，只含用户与助手文本。需要 Berth GUI 在运行。
    Digest {
        /// RFC 3339 时间；不给就读全部历史。
        #[arg(long)]
        since: Option<String>,
        /// 输出一个机器可读的 JSON 对象。
        #[arg(long)]
        json: bool,
    },
}

#[derive(Debug, Subcommand)]
enum BrowserCommand {
    /// 在 Berth 界面打开一个新的浏览器 Tab。
    Open { url: String },
    /// 列出已打开的浏览器 Tab。
    List,
    /// 读取指定浏览器 Tab 的页面正文与链接快照。
    Snapshot { tab_id: String },
    /// 读取指定浏览器 Tab 的 Console 报错日志。
    Console { tab_id: String },
    /// 用共享登录态的后台 Chromium 真实渲染并抓取网页正文。
    Fetch {
        url: String,
        #[arg(long, default_value_t = 12000)]
        timeout_ms: u64,
    },
}

fn run_browser_command(
    command: BrowserCommand,
    gui: Option<&std::ffi::OsString>,
) -> Result<(), CliError> {
    let payload = match command {
        BrowserCommand::Open { url } => serde_json::json!({ "action": "open", "url": url }),
        BrowserCommand::List => serde_json::json!({ "action": "list" }),
        BrowserCommand::Snapshot { tab_id } => {
            serde_json::json!({ "action": "snapshot", "tabId": tab_id })
        }
        BrowserCommand::Console { tab_id } => {
            serde_json::json!({ "action": "console", "tabId": tab_id })
        }
        BrowserCommand::Fetch { url, timeout_ms } => serde_json::json!({
            "action": "fetch_rendered",
            "url": url,
            "timeoutMs": timeout_ms
        }),
    };
    let result =
        gui_client::browser_action_with_endpoint(gui, payload).map_err(|e| CliError::user(e.message))?;
    println!(
        "{}",
        serde_json::to_string_pretty(&result).unwrap_or_else(|_| result.to_string())
    );
    Ok(())
}

#[derive(Debug, Subcommand)]
enum SourceCommand {
    /// 抓取当前激活或指定内置浏览器标签页并归档到知识库。
    Capture {
        /// 目标标签页：默认 `active`（当前激活页），或指定 `tabId`。
        #[arg(long, default_value = "active")]
        target: String,
        /// 归档到的知识库目录（如 `reading/rust`）。
        #[arg(long)]
        folder: Option<String>,
        /// 不归档离线 HTML 原件。
        #[arg(long)]
        no_archive: bool,
        /// 不下载并落盘文章图片。
        #[arg(long)]
        no_images: bool,
        /// 跳过去重检查，直接按新笔记归档。
        #[arg(long)]
        no_dedup: bool,
        /// 显式更新指定知识库笔记 ID（需配合 `--base-rev`）。
        #[arg(long)]
        note_id: Option<String>,
        /// 乐观锁基础版本号（配合 `--note-id` 或 `--on-conflict update`）。
        #[arg(long)]
        base_rev: Option<i64>,
        /// 同 URL 正文变化时的冲突策略：conflict | save_as_new | update。
        #[arg(long, value_parser = ["conflict", "save_as_new", "update"])]
        on_conflict: Option<String>,
        /// 以 JSON 格式输出轻量归档回执。
        #[arg(long)]
        json: bool,
    },
}

fn run_source_command(
    gui_endpoint: Option<&OsString>,
    command: SourceCommand,
) -> Result<(), CliError> {
    match command {
        SourceCommand::Capture {
            target,
            folder,
            no_archive,
            no_images,
            no_dedup,
            note_id,
            base_rev,
            on_conflict,
            json,
        } => {
            let parsed_conflict = on_conflict
                .as_deref()
                .map(source_capture::CaptureConflictPolicy::parse)
                .transpose()
                .map_err(|msg| {
                    source_capture::SourceCaptureError::invalid_params(msg).into_cli_error(json)
                })?;
            let options = source_capture::SourceCaptureOptions {
                target,
                folder,
                archive_original: !no_archive,
                download_images: !no_images,
                deduplicate: !no_dedup,
                note_id,
                base_rev,
                on_conflict: parsed_conflict,
            };
            source_capture::run_cli_capture(gui_endpoint, options, json)
        }
    }
}

#[derive(Debug, Subcommand)]
enum NodeCommand {
    /// 把 stdin / stdout 接到本机常驻的节点服务（不在就拉起）；由对方经 ssh 执行。
    Stdio,
    /// 常驻节点服务（由 stdio 拉起）。
    #[command(hide = true)]
    Serve,
    /// 本机资源快照，一行 JSON。Windows / macOS / Linux 都可用。
    Stats,
}

#[derive(Debug, Subcommand)]
enum GuiCommand {
    /// 返回 GUI 控制服务状态。
    Status {
        /// 输出一个机器可读的 JSON 对象。
        #[arg(long)]
        json: bool,
    },
}

/// 空间与项目都写名称（唯一的一部分也行）；项目也可以写绝对路径。
#[derive(Debug, Clone, Subcommand)]
enum SpaceCommand {
    /// 把项目放进空间；它原来在别的空间就移过来，还没加进 Berth 的目录给绝对路径。
    Add { space: String, project: String },
    /// 设为所在空间的主项目。
    Main { project: String },
    /// 改空间的名称。
    Rename { space: String, name: String },
    /// 把项目移出 Berth，会关掉它的终端和标签，不删文件；不带 --yes 只说明后果。
    Remove {
        project: String,
        /// 用户已同意。
        #[arg(long)]
        yes: bool,
    },
}

impl SpaceCommand {
    fn params(self) -> berth_control_proto::SpaceParams {
        use berth_control_proto::{SpaceAction, SpaceParams};
        let own_ref = std::env::var("BERTH_TARGET_REF").ok();
        let base = SpaceParams { own_ref, ..Default::default() };
        match self {
            Self::Add { space, project } => SpaceParams { action: SpaceAction::Add, space, project, ..base },
            Self::Main { project } => SpaceParams { action: SpaceAction::Main, project, ..base },
            Self::Rename { space, name } => SpaceParams { action: SpaceAction::Rename, space, name, ..base },
            Self::Remove { project, yes } => SpaceParams { action: SpaceAction::Remove, project, confirm: yes, ..base },
        }
    }
}

#[derive(Debug, Subcommand)]
enum ProjectCommand {
    /// 列出本数据实例里全部已注册项目（无需 GUI；实例为空时先启动一次 Berth GUI）。
    Ls {
        /// 只列出当前打开的项目。
        #[arg(long, default_value = "all")]
        scope: String,

        /// 输出一个机器可读的 JSON 对象。
        #[arg(long)]
        json: bool,
    },

    /// 添加（或重新打开）一个项目目录：GUI 在跑时经 GUI（界面随之刷新），否则直接写库（SSH / 无 GUI 服务器）。
    Add {
        /// 目录的绝对路径。
        path: PathBuf,

        /// 输出一个机器可读的 JSON 对象。
        #[arg(long)]
        json: bool,
    },
}

#[derive(Debug, Subcommand)]
enum ProviderCommand {
    /// 启动本地凭据代理（`run` 会按需自动启动，一般不用手动跑）：调用方用占位 token，以
    /// `http://127.0.0.1:<port>/p/<provider-id>/<protocol>` 为 base URL；
    /// 代理替换成真实 key，其余原样转发。
    #[command(hide = true)]
    Proxy {
        /// 监听的回环端口 [默认 15722，dev 实例 15723]。
        #[arg(long)]
        port: Option<u16>,
    },

    /// 打印调用方代替真实 key 使用的代理 token（首次使用时创建，存于钥匙串）。
    /// 它只是占位符，不是服务商 key；`--rotate` 会替换它，旧 token 立即失效。
    #[command(hide = true)]
    Token {
        /// 替换 token。
        #[arg(long)]
        rotate: bool,

        /// 输出一个机器可读的 JSON 对象。
        #[arg(long)]
        json: bool,
    },

    /// 把服务商主 API key 存入钥匙串（从 stdin 读取，不回显）。
    ///
    /// `printf %s "$KEY" | berth provider set-key 73`。
    SetKey {
        /// `berth provider list` 里的服务商 id 或名称（唯一，不区分大小写）。
        id: String,

        /// 输出一个机器可读的 JSON 对象。
        #[arg(long)]
        json: bool,
    },

    /// 用已存服务商运行命令（脚本、外部终端里的 Agent、任意工具），子进程拿不到真实 key。
    ///
    /// 子进程只拿到代理地址和占位 token。不带 `--agent` 时按端点设置 SDK 标准变量
    /// （OPENAI_BASE_URL / OPENAI_API_KEY、ANTHROPIC_BASE_URL / ANTHROPIC_API_KEY、
    /// GOOGLE_GEMINI_BASE_URL / GEMINI_API_KEY）以及 BERTH_PROVIDER_<ENDPOINT>_URL、
    /// BERTH_PROVIDER_TOKEN、BERTH_PROVIDER_MODELS。没有代理在跑时临时启动一个。
    /// `berth provider run deepseek --agent claude`（不带命令）像启动栏一样在本终端经 launch.js
    /// 启动 Agent，服务商经代理。示例：`berth provider run deepseek -- python draw.py`。
    Run {
        /// `berth provider list` 里的服务商 id 或名称（唯一，不区分大小写）。
        id: String,

        /// 经 launch.js 启动的 Agent 工具 id（如 claude、codex）；不能再接 `-- <命令>`。
        #[arg(long)]
        agent: Option<String>,

        /// 选用的模型（Agent 默认模型，或 BERTH_PROVIDER_MODEL）。
        #[arg(long)]
        model: Option<String>,

        /// 给读其他变量名的工具补变量：NAME=<endpoint> 设为该端点的代理地址，NAME=token 设为 token
        /// （如 --env DEEPSEEK_API_KEY=token）。可重复。
        #[arg(long = "env", value_name = "NAME=TARGET")]
        mappings: Vec<String>,

        /// Agent launch.js 的启动输入 name=value，与启动栏一致（如 --input expert=dev-expert）。
        /// 可重复；仅在不带 `-- <命令>` 时可用。
        #[arg(long = "input", requires = "agent")]
        input: Vec<String>,

        /// `--` 之后要运行的命令。带 `--agent` 且不给命令时，Agent 经自身 launch.js 启动，与从 Berth 启动完全一致。
        #[arg(last = true)]
        command: Vec<String>,
    },

    /// 以 `export` 行打印 `run` 会设置的同一组变量（不含真实 key）。
    ///
    /// 供 `eval "$(berth provider env 12)"`、shell profile 或（--dotenv）.env 文件使用。
    /// 不启动代理：使用期间保持 Berth 打开。
    Env {
        /// `berth provider list` 里的服务商 id 或名称（唯一，不区分大小写）。
        id: String,

        /// 同时设置 BERTH_PROVIDER_MODEL。
        #[arg(long)]
        model: Option<String>,

        /// 额外变量：NAME=<endpoint> 或 NAME=token。可重复。
        #[arg(long = "env", value_name = "NAME=TARGET")]
        mappings: Vec<String>,

        /// 打印 NAME=value 行（.env 格式）而不是 `export` 行。
        #[arg(long)]
        dotenv: bool,
    },

    /// 把全部自定义服务商导出为不含 key 的 JSON，用于备份。
    ///
    /// `berth provider export > providers.json`。在 设置 → 模型服务商 导入，之后再设置 key。
    Export,

    /// 列出可经代理使用的服务商：id、协议、是否已存 key（不显示 key）以及给调用方的 base URL。
    List {
        /// 打印的 base URL 使用的代理端口 [默认同 `proxy`]。
        #[arg(long)]
        port: Option<u16>,

        /// 输出一个机器可读的 JSON 数组。
        #[arg(long)]
        json: bool,
    },
}

#[derive(Debug, Subcommand)]
enum SessionCommand {
    /// 该 Agent 在该目录最新会话的最后一条 assistant 纯文本。无 sessions.json 声明退出码 7
    /// （kind=unsupported），没有该目录的会话退出码 4。
    Last {
        /// tools/<id> 的工具 id。
        #[arg(long)]
        agent: String,
        /// 会话工作目录（canonicalize 后精确匹配）。
        #[arg(long)]
        cwd: PathBuf,
        /// 正文字节上限，超出截断并标 truncated。
        #[arg(long)]
        max_bytes: Option<usize>,
        #[arg(long)]
        json: bool,
    },
    /// 当前项目（主项目与各 worktree，含已删的）的会话，最近活动在前；列：最后活动、Agent、会话 id、工作目录名、是否在跑、
    /// 首条用户发言。
    #[command(visible_alias = "ls")]
    List {
        /// 只看这个工具 id 的会话。
        #[arg(long)]
        agent: Option<String>,
        /// 只看这个工作目录（目录名）的会话。
        #[arg(long)]
        checkout: Option<String>,
        /// 只看在跑的会话（终端里的 Agent 或专家对话正在用的）。
        #[arg(long)]
        live: bool,
        /// 查全部项目，不只当前项目。
        #[arg(long, conflicts_with_all = ["checkout", "live"])]
        all: bool,
        /// 只看出现过这些词的会话（空格隔开的词要在同一条消息或同一次调用里），并给出命中的一句。
        #[arg(long, conflicts_with_all = ["checkout", "live"])]
        grep: Option<String>,
        /// 只看用过这个工具的会话（工具名的一部分即可）。
        #[arg(long, conflicts_with_all = ["checkout", "live"])]
        tool: Option<String>,
        /// 最后活动不早于这个时间：`14:32`、`2026-12-23` 或 RFC 3339。
        #[arg(long, conflicts_with_all = ["checkout", "live"])]
        since: Option<String>,
        /// 最后活动早于这个时间。
        #[arg(long, conflicts_with_all = ["checkout", "live"])]
        until: Option<String>,
        #[arg(long, default_value_t = 20)]
        limit: usize,
        #[arg(long)]
        json: bool,
    },
    /// 按会话 id 输出用户与助手文本，工具调用折叠为「→ 工具名 目标」；超出字节上限时省略较早的轮次。
    /// 没有该会话退出码 4。
    Show {
        /// `session list` 里的会话 id。
        id: String,
        /// 只在这个工具 id 的会话里找。
        #[arg(long)]
        agent: Option<String>,
        /// 只输出最后 N 轮（在 --grep 之后取）。
        #[arg(long)]
        tail: Option<usize>,
        /// 只输出用户发言。
        #[arg(long)]
        user_only: bool,
        /// 只输出含这个词的轮次（不区分大小写）。
        #[arg(long)]
        grep: Option<String>,
        #[arg(long, default_value_t = 16 * 1024)]
        max_bytes: usize,
        /// 改为输出启动输入：Agent 开工前收到的系统提示、指令文件、技能 / MCP 目录等，各项估算 token
        /// 与首次请求报回的精确总量（`--json` 时含各项原文）。
        #[arg(long)]
        context: bool,
        /// 改为输出完整消息（OpenAI chat 格式的 JSON，不截断、不折叠工具调用），供 scout 等分析工具导入；
        /// 不看 --tail / --user-only / --grep / --max-bytes。
        #[arg(long, conflicts_with = "context")]
        messages: bool,
        /// 改为整理好的全文：短会话直接输出，长会话输出目录与各文件路径（目录、完整对话、每次调用的参数与返回）。
        #[arg(long, conflicts_with_all = ["context", "messages", "user_only", "tail", "grep"])]
        open: bool,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Debug, Subcommand)]
enum TerminalCommand {
    /// 列出 live 终端：TERMINAL 列的 `项目:编号` 可直接给 capture/send 的 -t。
    #[command(visible_alias = "list")]
    Ls {
        /// 只看这个项目：ID、名称（或唯一前缀）、路径。
        #[arg(long)]
        project: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// 在已注册项目会话中创建 shell（或 `--agent` 启动 Agent），直接返回 target_ref，不切换 GUI。
    Create {
        /// 项目 ID、名称（或唯一前缀）、路径，必须明确提供。
        #[arg(long)]
        project: String,
        /// 执行 `tools/<id>/launch.js`，argv 与 GUI 启动栏一致。
        #[arg(long)]
        agent: Option<String>,
        /// 启动输入 name=value（字符串），可重复。
        #[arg(long = "input", requires = "agent")]
        input: Vec<String>,
        /// 启动输入 JSON 对象文件。
        #[arg(long, requires = "agent")]
        inputs_file: Option<PathBuf>,
        /// 模型服务商档案 ID（与 GUI 启动栏所选同一 id），写成启动档案交给 launch.js。
        #[arg(long, requires = "agent", value_parser = clap::value_parser!(i32).range(1..))]
        provider_id: Option<i32>,
        /// 启动模型 id（`$model`）；需同时给出 --provider-id。
        #[arg(long, requires = "provider_id")]
        model_id: Option<String>,
        /// 工作目录：项目根、其子目录或共享 git common dir 的 worktree。
        #[arg(long)]
        cwd: Option<PathBuf>,
        #[arg(long)]
        json: bool,
    },
    /// 在当前终端里接入一个项目的全部终端（手机 / SSH 远程用）；`C-b d` 退出，终端继续跑。
    #[command(after_long_help = ATTACH_KEYS)]
    Attach {
        /// 项目 ID、名称（或唯一前缀）、路径。
        #[arg(short = 's', long = "project")]
        session: String,
    },
    /// 读取终端末尾的纯文本。
    Capture {
        /// 终端：编号（自己项目内）、`项目:编号`（见 terminal ls）或 target_ref。
        #[arg(short = 't', long = "target-ref", visible_alias = "target")]
        target_ref: String,
        #[arg(long)]
        lines: Option<u32>,
        #[arg(long)]
        json: bool,
    },
    /// 向终端发送文字或一个按键。
    Send {
        /// 终端：编号（自己项目内）、`项目:编号`（见 terminal ls）或 target_ref。
        #[arg(short = 't', long = "target-ref", visible_alias = "target")]
        target_ref: String,
        #[arg(long, allow_hyphen_values = true)]
        text: Option<String>,
        #[arg(long)]
        key: Option<String>,
        /// 以括号粘贴写入 --text（不含 Enter）；pane 未开启括号粘贴时拒绝（kind=paste_unsupported）。
        #[arg(long, requires = "text")]
        paste: bool,
        #[arg(long)]
        json: bool,
    },
    /// 关闭终端（结束其中的进程），与 GUI 关闭终端相同。
    Close {
        /// 终端：编号（自己项目内）、`项目:编号`（见 terminal ls）或 target_ref。
        #[arg(short = 't', long = "target-ref", visible_alias = "target")]
        target_ref: String,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Debug)]
struct CliError {
    exit_code: u8,
    message: String,
    json_message: Option<String>,
}

impl CliError {
    fn user(message: impl Into<String>) -> Self {
        Self {
            exit_code: EXIT_USER_ERROR,
            message: message.into(),
            json_message: None,
        }
    }

    fn not_found(message: impl Into<String>) -> Self {
        Self {
            exit_code: EXIT_TARGET_NOT_FOUND,
            message: message.into(),
            json_message: None,
        }
    }

    fn rejected(message: impl Into<String>) -> Self {
        Self {
            exit_code: EXIT_REJECTED,
            message: message.into(),
            json_message: None,
        }
    }

    /// 用户输入错误 + 机器信封（信封码与退出码同为 2）。
    fn user_json(message: impl Into<String>, json_message: String) -> Self {
        Self {
            exit_code: EXIT_USER_ERROR,
            message: message.into(),
            json_message: Some(json_message),
        }
    }

    /// 只带退出码的失败：输出已经由业务路径打印。
    fn silent(exit_code: u8) -> Self {
        Self {
            exit_code,
            message: String::new(),
            json_message: None,
        }
    }

    fn from_runtime(error: impl ToString) -> Self {
        let message = error.to_string();
        let exit_code = if message.contains("not found")
            || message.contains("can't find")
            || message.contains("does not exist")
        {
            EXIT_TARGET_NOT_FOUND
        } else {
            EXIT_DAEMON_UNAVAILABLE
        };
        Self {
            exit_code,
            message,
            json_message: None,
        }
    }

    fn from_gui(error: gui_client::GuiClientError, json: bool) -> Self {
        Self {
            exit_code: error.exit_code,
            message: error.message.clone(),
            json_message: json.then(|| gui_client::error_json(&error)),
        }
    }
}

/// 作用于单个项目的命令：写成 berth project <项目> <命令> …
const PROJECT_SCOPED: [&str; 3] = ["knowledge", "session", "member"];

/// berth [选项] project <项目> <项目级命令> … → (`<项目>`, 去掉 `project <项目>` 的 argv)。
/// 其他形式原样返回、项目为 `None`。项目级命令都按当前目录找项目，调用方切到项目目录后照常解析。
fn split_project_scope(mut args: Vec<OsString>) -> (Option<String>, Vec<OsString>) {
    // 跳过全局选项（`-L/-S/--gui` 带值），第一个位置参数是 `project` 才算。
    let mut index = 1;
    while let Some(arg) = args.get(index).and_then(|arg| arg.to_str()) {
        match arg {
            "-L" | "-S" | "--gui" => index += 2,
            _ if arg.starts_with('-') => index += 1,
            _ => break,
        }
    }
    let token = |offset: usize| args.get(index + offset).and_then(|arg| arg.to_str());
    match (token(0), token(1), token(2)) {
        (Some("project"), Some(project), Some(command)) if PROJECT_SCOPED.contains(&command) => {
            let project = project.to_owned();
            args.drain(index..index + 2);
            (Some(project), args)
        }
        _ => (None, args),
    }
}

fn main() -> ExitCode {
    // 隐藏终端守护进程入口：跳过 CLI 的实例数据库与项目作用域解析，避免常驻进程多做初始化。
    let raw_args: Vec<OsString> = std::env::args_os().collect();
    if daemon::should_run_as_daemon(&raw_args) {
        // 守护进程的环境是之后所有终端的底子；拉起它的可能是某个 Agent 会话里的 berth。
        berth_term_os::launch_env::leave_pane();
        return daemon::run_from_args(raw_args.into_iter().skip(1));
    }
    // git 凭证助手（askpass 脚本以 --credential-helper 参数调用）：stdout 是协议通道。
    #[cfg(feature = "serve")]
    if raw_args.iter().any(|arg| arg == OsStr::new("--credential-helper")) {
        return serve::run_credential_helper();
    }
    // 会话归属、单机知识库按空间算；拿不到库（没装 GUI 的机器）时沿用仓库里的 `.berth/`。
    if let Ok(instance) = project::resolve_instance(false) {
        berth_project_core::space::configure(&instance);
    }
    let (project, args) = split_project_scope(raw_args);
    if let Some(project) = project {
        let entered = project::project_dir(&project).and_then(|dir| {
            std::env::set_current_dir(&dir)
                .map_err(|error| CliError::user(format!("{}: {error}", dir.display())))
        });
        if let Err(error) = entered {
            eprintln!("berth: {}", error.message);
            return ExitCode::from(error.exit_code);
        }
    }
    let cli = Cli::try_parse_from(args).unwrap_or_else(|error| {
        if error.use_stderr()
            && std::env::args_os().any(|arg| arg.as_os_str() == OsStr::new("--json"))
        {
            println!("{}", clap_error_json(&error));
            std::process::exit(i32::from(EXIT_USER_ERROR));
        }
        error.exit()
    });
    match run(cli) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            if let Some(json) = error.json_message {
                println!("{json}");
            } else if !error.message.is_empty() {
                eprintln!("berth: {}", error.message);
            }
            ExitCode::from(error.exit_code)
        }
    }
}

fn clap_error_json(error: &clap::Error) -> String {
    serde_json::json!({ "error": { "kind": "invalid_params", "message": error.to_string() } })
        .to_string()
}

fn terminal_runtime_error(error: std::io::Error, json: bool) -> CliError {
    let message = format!("failed to initialize terminal runtime: {error}");
    let json_message = json.then(|| {
        serde_json::json!({ "error": { "kind": "rejected", "message": message } }).to_string()
    });
    CliError {
        exit_code: EXIT_REJECTED,
        message,
        json_message,
    }
}

/// `berth node stats`：一行 JSON，与节点 `Request::Stats` 同一份结构。
fn print_node_stats() -> Result<(), CliError> {
    let stats = berth_node::stats::collect().map_err(CliError::user)?;
    println!(
        "{}",
        serde_json::to_string(&stats).map_err(|error| CliError::user(error.to_string()))?
    );
    Ok(())
}

fn run(cli: Cli) -> Result<(), CliError> {
    if let Command::RemoteExec(args) = cli.command {
        return remote_exec::run(args);
    }
    #[cfg(feature = "serve")]
    if let Command::Serve = cli.command {
        return serve::run();
    }
    #[cfg(feature = "serve")]
    if let Command::Remote { command } = cli.command {
        return remote::run(command);
    }
    if let Command::Service { command } = cli.command {
        return service::run(command);
    }
    if let Command::Hub { command } = cli.command {
        return hub::run(command);
    }
    if let Command::Mesh { command } = cli.command {
        return mesh::run(command);
    }
    if let Command::SelfUpdate(args) = cli.command {
        return self_update::run(args);
    }
    if let Command::Mcp { command } = cli.command {
        return mcp::run(command);
    }
    if let Command::Browser { command } = cli.command {
        return run_browser_command(command, cli.gui.as_ref());
    }
    if let Command::Source { command } = cli.command {
        return run_source_command(cli.gui.as_ref(), command);
    }
    if let Command::Node { command } = &cli.command {
        // stats 不经 unix 的 node 模块：Windows 设备靠这一次性命令当探针。
        if let NodeCommand::Stats = command {
            return print_node_stats();
        }
        #[cfg(unix)]
        return match command {
            NodeCommand::Stdio => node::stdio(),
            NodeCommand::Serve => node::serve(),
            NodeCommand::Stats => unreachable!("stats handled above"),
        };
        #[cfg(not(unix))]
        {
            let _ = command;
            return Err(CliError::user(
                "berth node is not supported on this platform",
            ));
        }
    }
    // tools 子命令只读写插件文件，不连接 daemon。
    if let Command::Tools { command } = cli.command {
        return tools::run(command);
    }
    if let Command::Todo { command } = cli.command {
        return todo::run(command);
    }
    // GUI 控制面命令不连接终端 daemon。
    let gui_endpoint = cli.gui.as_ref();
    match &cli.command {
        Command::Gui {
            command: GuiCommand::Status { json },
        } => {
            return gui_client::status(gui_endpoint, *json)
                .map_err(|error| CliError::from_gui(error, *json));
        }
        Command::Provider {
            command: ProviderCommand::Proxy { port },
        } => return provider_proxy::run(*port),
        Command::Provider {
            command: ProviderCommand::List { port, json },
        } => return provider_proxy::list(*port, *json),
        Command::Provider {
            command: ProviderCommand::Token { rotate, json },
        } => return provider_proxy::token(*rotate, *json),
        Command::Provider {
            command: ProviderCommand::SetKey { id, json },
        } => return provider_proxy::set_key(id, *json),
        Command::Provider {
            command: ProviderCommand::Export,
        } => return provider_proxy::export(),
        Command::Provider {
            command:
                ProviderCommand::Run {
                    id,
                    agent,
                    model,
                    mappings,
                    input,
                    command,
                },
        } => {
            let inputs = match agent {
                Some(_) if !input.is_empty() => {
                    tools::inputs::collect(None, input, "provider.run", false)?
                }
                _ => Default::default(),
            };
            return provider_run::run(
                id,
                agent.as_deref(),
                model.as_deref(),
                mappings,
                &inputs,
                command,
            );
        }
        Command::Provider {
            command:
                ProviderCommand::Env {
                    id,
                    model,
                    mappings,
                    dotenv,
                },
        } => return provider_run::print_env(id, model.as_deref(), mappings, *dotenv),
        Command::Session {
            command:
                SessionCommand::Last {
                    agent,
                    cwd,
                    max_bytes,
                    json,
                },
        } => return session::last(agent, cwd, *max_bytes, *json),
        Command::Session {
            command:
                SessionCommand::List {
                    agent,
                    checkout,
                    live,
                    all,
                    grep,
                    tool,
                    since,
                    until,
                    limit,
                    json,
                },
        } => {
            if *all || [grep, tool, since, until].iter().any(|option| option.is_some()) {
                let time = |text: &Option<String>| text.as_deref().map(session_log::parse_time).transpose();
                let found = session_log::find(&session_log::Query {
                    words: grep.clone(),
                    agent: agent.clone(),
                    project: (!all).then(std::env::current_dir).transpose().map_err(CliError::from_runtime)?,
                    since: time(since)?,
                    until: time(until)?,
                    tool: tool.clone(),
                    limit: Some(*limit),
                    own: tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                        .ok()
                        .and_then(|runtime| runtime.block_on(crate::workspace_terminal::own_session())),
                })?;
                println!("{}", if *json { found.json().to_string() } else { found.render() });
                return Ok(());
            }
            let options = session::ListOptions {
                agent: agent.clone(),
                checkout: checkout.clone(),
                live: *live,
                limit: *limit,
            };
            return session::list(&options, *json);
        }
        Command::Session {
            command:
                SessionCommand::Show {
                    id,
                    agent,
                    tail,
                    user_only,
                    grep,
                    max_bytes,
                    context,
                    messages,
                    open,
                    json,
                },
        } => {
            if *open {
                println!("{}", session_log::open(id, agent.as_deref(), *json)?);
                return Ok(());
            }
            let options = session::ShowOptions {
                tail: *tail,
                user_only: *user_only,
                grep: grep.clone(),
                max_bytes: *max_bytes,
                context: *context,
                messages: *messages,
            };
            return session::show(id, agent.as_deref(), &options, *json);
        }
        Command::Project {
            command: ProjectCommand::Ls { scope, json },
        } => {
            let scope = parse_project_scope(scope)?;
            return project::list(scope, *json);
        }
        Command::Project {
            command: ProjectCommand::Add { path, json },
        } => {
            // GUI 在跑就交给它（写库 + 刷新界面）；不在（含无显示的 SSH / 服务器）直接写库，不为此拉起 GUI。
            let path = path.display().to_string();
            return match gui_client::project_add(gui_endpoint, path.clone(), *json) {
                Err(error) if error.exit_code == EXIT_GUI_UNAVAILABLE => project::add(&path, *json),
                result => result.map_err(|error| CliError::from_gui(error, *json)),
            };
        }
        Command::Open {
            target,
            line,
            wait,
            timeout,
            json,
        } => {
            if let Some(timeout) = timeout {
                if *timeout == 0 || *timeout > OPEN_TIMEOUT_MAX_SECS {
                    return Err(CliError::user(format!(
                        "--timeout must be between 1 and {OPEN_TIMEOUT_MAX_SECS} seconds"
                    )));
                }
            }
            return gui_client::open(
                gui_endpoint,
                target,
                *line,
                *wait,
                timeout.unwrap_or(crate::OPEN_TIMEOUT_DEFAULT_SECS),
                *json,
            )
            .map_err(|error| CliError::from_gui(error, *json));
        }
        Command::Space(command) => {
            let text = gui_client::space_edit(gui_endpoint, &command.clone().params())
                .map_err(|error| CliError::from_gui(error, false))?;
            println!("{text}");
            return Ok(());
        }
        Command::Find { words } => {
            let params = berth_control_proto::FindParams {
                find: words.join(" "),
                own_ref: std::env::var("BERTH_TARGET_REF").ok(),
                ..Default::default()
            };
            let found = gui_client::find(gui_endpoint, &params).map_err(|error| CliError::from_gui(error, false))?;
            println!("{}", found.text);
            return Ok(());
        }
        _ => {}
    }

    if let Command::Member { command } = &cli.command {
        // 只读终端库存给检出标在跑的 Agent：与 `berth terminal` 同一端点规则，端点不存在时不连。
        let socket = default_socket(cli.socket_name.as_deref(), cli.socket_path.as_deref());
        return member::run(command.clone(), socket.as_deref());
    }

    if let Command::Knowledge { command } = &cli.command {
        if let KnowledgeCommand::Digest { since, json } = command {
            return knowledge::digest(gui_endpoint, since.clone(), *json);
        }
        return knowledge::network::dispatch(command);
    }

    match &cli.command {
        Command::Group { args } => {
            let socket = default_socket(cli.socket_name.as_deref(), cli.socket_path.as_deref());
            std::process::exit(group::run(args, socket, gui_endpoint));
        }
        Command::Guide { check: true, .. } => {
            let problems = guide::check();
            for line in &problems {
                println!("{line}");
            }
            if problems.is_empty() {
                println!("用户补充里的命令都能解析");
                return Ok(());
            }
            std::process::exit(1);
        }
        Command::Guide {
            topic: Some(topic), ..
        } => {
            print!("{}", guide::topic(topic).map_err(CliError::user)?);
            return Ok(());
        }
        Command::Guide { .. } => {
            print!("{}{}", guide::space_line(), expert_line().unwrap_or_default());
            println!();
            print!("{}", guide::overview());
            return Ok(());
        }
        Command::InstallShim => {
            let path = shim::install().map_err(CliError::from_runtime)?;
            println!("installed {}", path.display());
            return Ok(());
        }
        Command::UninstallShim => {
            let path = shim::uninstall().map_err(CliError::from_runtime)?;
            println!("removed {}", path.display());
            return Ok(());
        }
        Command::Doctor { device, at, trace, state, find, min_ms, no_ui, json } => {
            let options = doctor::Options { device: device.clone(), at: at.clone(), gui: gui_endpoint.cloned(), no_ui: *no_ui };
            let look = match (trace, state) {
                (true, _) => doctor::Look::Trace(doctor::Filter { find: find.clone(), min_ms: *min_ms }),
                (_, true) => doctor::Look::State { find: find.clone() },
                _ if find.is_some() => return Err(CliError::user("--find needs --trace or --state")),
                _ => doctor::Look::Check { json: *json },
            };
            return doctor::run(options, look);
        }
        _ => {}
    }

    let terminal_json = matches!(
        &cli.command,
        Command::Terminal {
            command: TerminalCommand::Ls { json: true, .. }
                | TerminalCommand::Create { json: true, .. }
                | TerminalCommand::Capture { json: true, .. }
                | TerminalCommand::Send { json: true, .. }
                | TerminalCommand::Close { json: true, .. },
            ..
        }
    );
    // 传入 `--device` 时直接走跨设备 mesh 通道，不连接本机 termd。
    if let Command::Terminal {
        device: Some(ref device),
        ref command,
    } = cli.command
    {
        return run_remote_terminal(device, command, terminal_json);
    }
    let socket = resolve_endpoint(cli.socket_name.as_deref(), cli.socket_path.as_deref())
        .map(LocalEndpoint::into_path)
        .map_err(|error| {
            if terminal_json {
                CliError::user_json(error.to_string(), serde_json::json!({ "error": { "kind": "invalid_params", "message": error.to_string() } }).to_string())
            } else {
                CliError::from_runtime(error)
            }
        })?;
    match cli.command {
        Command::Attach { session }
        | Command::Terminal {
            device: None,
            command: TerminalCommand::Attach { session },
        } => attach(&socket, &session),
        Command::Lock {
            name,
            release,
            command,
        } => lock(&socket, &name, release, &command),
        Command::Terminal {
            device: None,
            command,
        } => {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(|error| terminal_runtime_error(error, terminal_json))?;
            runtime.block_on(async {
                match command {
                    TerminalCommand::Ls { project, json } => {
                        let project = match project {
                            Some(query) => {
                                Some(workspace_terminal::resolve_project_id(&query, json).await?)
                            }
                            None => None,
                        };
                        workspace_terminal::list(&socket, project, json).await
                    }
                    TerminalCommand::Create {
                        project,
                        agent,
                        input,
                        inputs_file,
                        provider_id,
                        model_id,
                        cwd,
                        json,
                    } => {
                        let project =
                            workspace_terminal::resolve_project_id(&project, json).await?;
                        let agent = match agent {
                            Some(tool) => {
                                let inputs = tools::inputs::collect(
                                    inputs_file.as_deref(),
                                    &input,
                                    "terminal.create",
                                    json,
                                )?;
                                Some((tool, inputs))
                            }
                            None => None,
                        };
                        workspace_terminal::create(
                            &socket,
                            gui_endpoint,
                            project,
                            agent,
                            provider_id,
                            model_id.as_deref(),
                            cwd.as_deref(),
                            json,
                        )
                        .await
                    }
                    TerminalCommand::Capture {
                        target_ref,
                        lines,
                        json,
                    } => {
                        let screen =
                            workspace_terminal::capture(&socket, &target_ref, lines, json).await?;
                        if json {
                            println!("{screen}");
                        } else {
                            print!("{}", screen["content"].as_str().unwrap_or_default());
                        }
                        Ok(())
                    }
                    TerminalCommand::Send {
                        target_ref,
                        text,
                        key,
                        paste,
                        json,
                    } => {
                        workspace_terminal::send(&socket, &target_ref, text, key, paste, json)
                            .await?;
                        if json {
                            println!("{}", serde_json::json!({ "sent": true }));
                        }
                        Ok(())
                    }
                    TerminalCommand::Close { target_ref, json } => {
                        workspace_terminal::close(&socket, &target_ref, json).await?;
                        if json {
                            println!("{}", serde_json::json!({ "closed": true }));
                        }
                        Ok(())
                    }
                    TerminalCommand::Attach { .. } => {
                        unreachable!("attach is handled before the async runtime")
                    }
                }
            })
        }
        command => {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(CliError::from_runtime)?;
            runtime.block_on(run_control(command, socket))
        }
    }
}

async fn run_control(command: Command, socket: PathBuf) -> Result<(), CliError> {
    let terminal = connect_sdk(&socket).await?;
    match command {
        Command::Ls => list_sessions(&terminal).await,
        Command::Attach { .. }
        | Command::Lock { .. }
        | Command::Group { .. }
        | Command::Member { .. } => {
            unreachable!("attach and lock are handled before creating the async runtime")
        }
        Command::InstallShim
        | Command::UninstallShim
        | Command::Doctor { .. }
        | Command::Guide { .. }
        | Command::Todo { .. }
        | Command::Knowledge { .. } => {
            unreachable!("shim commands are handled before connecting to the daemon")
        }
        Command::Gui { .. }
        | Command::Find { .. }
        | Command::Space(_)
        | Command::Project { .. }
        | Command::Terminal { .. }
        | Command::Session { .. }
        | Command::Provider { .. }
        | Command::Open { .. } => {
            unreachable!("GUI commands are handled before connecting to the daemon")
        }
        Command::Tools { .. }
        | Command::Node { .. }
        | Command::RemoteExec(_)
        | Command::Mcp { .. }
        | Command::Browser { .. }
        | Command::Source { .. }
        | Command::Service { .. }
        | Command::Hub { .. }
        | Command::Mesh { .. }
        | Command::SelfUpdate(_) => {
            unreachable!("tools, node, mcp, browser, service and self-update commands are handled before connecting to the daemon")
        }
        #[cfg(feature = "serve")]
        Command::Serve | Command::Remote { .. } => {
            unreachable!("serve/remote commands are handled before connecting to the daemon")
        }
    }
}

/// 成员列表与专家对话后台进程用的 termd 端点，与 `berth terminal` 同一规则：显式指定（`-S` / `-L`）或在 Berth
/// 终端里用它的端点，否则用默认端点；默认端点不存在（无 termd 的服务器）时不连。
fn default_socket(name: Option<&OsStr>, path: Option<&Path>) -> Option<PathBuf> {
    let explicit = name.is_some() || path.is_some() || std::env::var_os("BERTH").is_some();
    resolve_endpoint(name, path)
        .ok()
        .map(LocalEndpoint::into_path)
        .filter(|path| explicit || path.exists())
}

fn parse_project_scope(value: &str) -> Result<berth_control_proto::ProjectScope, CliError> {
    match value {
        "all" => Ok(berth_control_proto::ProjectScope::All),
        "open" => Ok(berth_control_proto::ProjectScope::Open),
        other => Err(CliError::user(format!(
            "invalid scope '{other}'; expected 'all' or 'open'"
        ))),
    }
}

async fn connect_sdk(socket: &Path) -> Result<Terminal, CliError> {
    TerminalClientBuilder::new()
        .unix_socket(socket.to_path_buf())
        .connect_or_start()
        .await
        .map_err(CliError::from_runtime)
}

/// 数据实例的项目目录与命名空间；实例不可用时为 `None`，ls / attach 退回按 cwd 展示与匹配。
async fn project_catalog() -> Option<(String, Vec<CatalogEntry>)> {
    let instance = project::resolve_instance(false).ok()?;
    let catalog = project::catalog_entries(&instance, berth_control_proto::ProjectScope::All)
        .await
        .ok()?;
    Some((instance.namespace_key().ok()?, catalog))
}

/// 会话所属的已注册项目。
fn session_project<'a>(
    session: &str,
    catalog: &'a Option<(String, Vec<CatalogEntry>)>,
) -> Option<&'a CatalogEntry> {
    let (namespace, entries) = catalog.as_ref()?;
    match classify_session(session, namespace, entries) {
        SessionOwnership::Project(entry) => Some(entry),
        _ => None,
    }
}

/// 属于其他数据实例（正式版 / dev）的项目会话，与 `terminal ls` 一样不列出。
fn is_foreign_session(session: &str, catalog: &Option<(String, Vec<CatalogEntry>)>) -> bool {
    catalog.as_ref().is_some_and(|(namespace, entries)| {
        matches!(
            classify_session(session, namespace, entries),
            SessionOwnership::Foreign
        )
    })
}

async fn list_sessions(terminal: &Terminal) -> Result<(), CliError> {
    let sessions = terminal
        .list_sessions()
        .await
        .map_err(CliError::from_runtime)?;
    if sessions.is_empty() {
        println!("no live terminals");
        return Ok(());
    }

    let panes = terminal
        .find_panes()
        .all()
        .await
        .map_err(CliError::from_runtime)?;
    let catalog = project_catalog().await;
    println!("{:<20} {:<5} {:<9} PATH", "PROJECT", "ID", "TERMINALS");
    for session in sessions
        .into_iter()
        .filter(|session| !is_foreign_session(session.as_str(), &catalog))
    {
        let session_panes = panes
            .iter()
            .filter(|pane| pane.session_name == session)
            .collect::<Vec<_>>();
        let windows = session_panes
            .iter()
            .map(|pane| pane.window_index)
            .collect::<BTreeSet<_>>();
        // 项目会话名是哈希键，只显示项目名；未注册的会话（独立 / 外部）原样显示会话名。
        let (name, id, path) = match session_project(session.as_str(), &catalog) {
            Some(entry) => (entry.name.clone(), entry.id.to_string(), entry.path.clone()),
            None => {
                let cwd = session_panes
                    .iter()
                    .find_map(|pane| pane.working_directory.clone())
                    .filter(|cwd| !cwd.is_empty())
                    .unwrap_or_else(|| "-".to_owned());
                (session.to_string(), "-".to_owned(), cwd)
            }
        };
        println!("{name:<20} {id:<5} {:<9} {path}", windows.len());
    }
    Ok(())
}

/// 未注册目录的会话按 pane cwd 的末段名匹配 attach 参数。
fn project_label(cwd: &str) -> &str {
    let trimmed = cwd.trim().trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        return "-";
    }
    trimmed
        .rsplit(['/', '\\'])
        .find(|part| !part.is_empty())
        .unwrap_or(trimmed)
}

fn pane_matches_project(pane: &DiscoveredPane, query: &str) -> bool {
    let query = query.trim();
    if query.is_empty() {
        return false;
    }
    let cwd = pane.working_directory.as_deref().unwrap_or_default();
    let normalized_query = query.trim_end_matches(['/', '\\']);
    cwd == query
        || cwd == normalized_query
        || project_label(cwd) == query
        || project_label(cwd).starts_with(query)
}

async fn resolve_attach_target(terminal: &Terminal, query: &str) -> Result<SessionName, CliError> {
    let query = query.trim();
    if query.is_empty() {
        return Err(CliError::user("session or project name cannot be empty"));
    }

    let sessions = terminal
        .list_sessions()
        .await
        .map_err(CliError::from_runtime)?;
    if let Some(exact) = sessions.iter().find(|session| session.as_str() == query) {
        return Ok(exact.clone());
    }
    // 已注册项目按 ID / 名称 / 路径匹配；未注册目录再退回按 pane cwd 匹配。
    let catalog = project_catalog().await;
    if let Some((_, entries)) = &catalog {
        match project::match_project(entries, query) {
            Ok(entry) => {
                return sessions
                    .iter()
                    .find(|session| {
                        session_project(session.as_str(), &catalog)
                            .is_some_and(|owner| owner.id == entry.id)
                    })
                    .cloned()
                    .ok_or_else(|| {
                        CliError::not_found(format!(
                            "project '{}' has no live terminals; open one in Berth or run `berth terminal create --project {}`",
                            entry.name, entry.id
                        ))
                    });
            }
            Err((EXIT_TARGET_NOT_FOUND, _)) => {}
            Err((code, message)) => {
                return Err(CliError {
                    exit_code: code,
                    message,
                    json_message: None,
                })
            }
        }
    }

    let panes = terminal
        .find_panes()
        .all()
        .await
        .map_err(CliError::from_runtime)?;
    let mut matches = BTreeSet::new();
    for pane in panes
        .iter()
        .filter(|pane| pane_matches_project(pane, query))
    {
        matches.insert(pane.session_name.to_string());
    }

    match matches.len() {
        1 => Ok(matches
            .into_iter()
            .next()
            .map(|session| parse_session(&session))
            .expect("one match is present")?),
        0 => Err(CliError {
            exit_code: EXIT_TARGET_NOT_FOUND,
            message: format!("no session or project matches '{query}'"),
            json_message: None,
        }),
        _ => {
            let choices = matches
                .into_iter()
                .map(|session| session.to_string())
                .collect::<Vec<_>>()
                .join(", ");
            Err(CliError::user(format!(
                "project '{query}' is ambiguous; matching sessions: {choices}"
            )))
        }
    }
}

/// 在 termd 的 server-local FIFO 锁内执行命令；命令的退出码原样传播。
fn lock(socket: &Path, name: &str, release: bool, command: &[String]) -> Result<(), CliError> {
    use berth_term_proto::{Request, Response, WaitForMode, WaitForRequest};
    let mut connection = connect(socket).map_err(CliError::from_runtime)?;
    // 排队可能很久：取消读超时。
    connection
        .wait_without_timeout()
        .map_err(CliError::from_runtime)?;
    let mut call = |mode| {
        let request = Request::WaitFor(WaitForRequest {
            channel: name.to_owned(),
            mode,
        });
        match connection.roundtrip(&request) {
            Ok(Response::WaitFor(_)) => Ok(()),
            Ok(Response::Error(error)) => Err(CliError::rejected(error.error.to_string())),
            Ok(other) => Err(CliError::rejected(format!(
                "unexpected response: {other:?}"
            ))),
            Err(error) => Err(CliError::from_runtime(error)),
        }
    };
    if release {
        return call(WaitForMode::Unlock);
    }
    call(WaitForMode::Lock)?;
    // 持锁期间 Ctrl-C / SIGTERM 交给子进程处理，自己留下来解锁；
    // 处理函数（非 SIG_IGN）在 exec 时复位，子进程仍按默认方式响应。
    #[cfg(unix)]
    for signal in [signal_hook::consts::SIGINT, signal_hook::consts::SIGTERM] {
        let _ = signal_hook::flag::register(signal, Default::default());
    }
    let status = std::process::Command::new(&command[0])
        .args(&command[1..])
        .status();
    call(WaitForMode::Unlock)?;
    let status = status.map_err(|error| CliError::user(format!("{}: {error}", command[0])))?;
    match status.code() {
        Some(0) => Ok(()),
        code => Err(CliError::silent(code.map_or(1, |code| code as u8))),
    }
}

/// 将 `TerminalCommand` 编码为可在目标组网节点执行的远程终端子命令参数数组；
/// 返回 `(子命令参数, 是否交互模式)`。
fn build_remote_terminal_args(command: &TerminalCommand) -> (Vec<String>, bool) {
    let mut args = Vec::new();
    match command {
        TerminalCommand::Ls { project, json } => {
            args.push("ls".to_owned());
            if let Some(p) = project {
                args.push("--project".to_owned());
                args.push(p.clone());
            }
            if *json {
                args.push("--json".to_owned());
            }
            (args, false)
        }
        TerminalCommand::Create {
            project,
            agent,
            input,
            inputs_file,
            provider_id,
            model_id,
            cwd,
            json,
        } => {
            args.push("create".to_owned());
            args.push("--project".to_owned());
            args.push(project.clone());
            if let Some(a) = agent {
                args.push("--agent".to_owned());
                args.push(a.clone());
            }
            for item in input {
                args.push("--input".to_owned());
                args.push(item.clone());
            }
            if let Some(file) = inputs_file {
                args.push("--inputs-file".to_owned());
                args.push(file.to_string_lossy().into_owned());
            }
            if let Some(pid) = provider_id {
                args.push("--provider-id".to_owned());
                args.push(pid.to_string());
            }
            if let Some(mid) = model_id {
                args.push("--model-id".to_owned());
                args.push(mid.clone());
            }
            if let Some(dir) = cwd {
                args.push("--cwd".to_owned());
                args.push(dir.to_string_lossy().into_owned());
            }
            if *json {
                args.push("--json".to_owned());
            }
            (args, false)
        }
        TerminalCommand::Attach { session } => {
            args.push("attach".to_owned());
            args.push("-s".to_owned());
            args.push(session.clone());
            (args, true)
        }
        TerminalCommand::Capture {
            target_ref,
            lines,
            json,
        } => {
            args.push("capture".to_owned());
            args.push("-t".to_owned());
            args.push(target_ref.clone());
            if let Some(n) = lines {
                args.push("--lines".to_owned());
                args.push(n.to_string());
            }
            if *json {
                args.push("--json".to_owned());
            }
            (args, false)
        }
        TerminalCommand::Send {
            target_ref,
            text,
            key,
            paste,
            json,
        } => {
            args.push("send".to_owned());
            args.push("-t".to_owned());
            args.push(target_ref.clone());
            if let Some(t) = text {
                args.push("--text".to_owned());
                args.push(t.clone());
            }
            if *paste {
                args.push("--paste".to_owned());
            }
            if let Some(k) = key {
                args.push("--key".to_owned());
                args.push(k.clone());
            }
            if *json {
                args.push("--json".to_owned());
            }
            (args, false)
        }
        TerminalCommand::Close { target_ref, json } => {
            args.push("close".to_owned());
            args.push("-t".to_owned());
            args.push(target_ref.clone());
            if *json {
                args.push("--json".to_owned());
            }
            (args, false)
        }
    }
}

/// 经 mesh 通道转发带 `--device` 的终端子命令到目标在线节点。
fn run_remote_terminal(
    device: &str,
    command: &TerminalCommand,
    json: bool,
) -> Result<(), CliError> {
    let (sub_args, interactive) = build_remote_terminal_args(command);
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .map_err(|error| terminal_runtime_error(error, json))?;
    let result = runtime.block_on(mesh_ops::run_remote_terminal_cli(
        device,
        sub_args,
        interactive,
    ));
    if interactive {
        runtime.shutdown_background();
    }
    let output = result.map_err(|err| {
        if json && err.json_message.is_none() {
            let kind = if err.exit_code == EXIT_REJECTED {
                "forbidden"
            } else if err.exit_code == EXIT_TARGET_NOT_FOUND {
                "not_found"
            } else {
                "remote_error"
            };
            CliError {
                exit_code: err.exit_code,
                json_message: Some(
                    serde_json::json!({
                        "error": { "kind": kind, "message": err.message }
                    })
                    .to_string(),
                ),
                message: err.message,
            }
        } else {
            err
        }
    })?;

    if !interactive {
        if !output.stdout.is_empty() {
            print!("{}", output.stdout);
        }
        if !output.stderr.is_empty() {
            eprint!("{}", output.stderr);
        }
    }
    if output.exit_code == 0 {
        Ok(())
    } else {
        let code = (output.exit_code & 0xff) as u8;
        Err(CliError::silent(if code == 0 { 1 } else { code }))
    }
}

fn attach(socket: &Path, session: &str) -> Result<(), CliError> {
    let target = {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(CliError::from_runtime)?;
        runtime.block_on(async {
            let terminal = connect_sdk(socket).await?;
            resolve_attach_target(&terminal, session).await
        })?
    };
    ensure_daemon_running(socket)?;
    let connection = connect(socket).map_err(CliError::from_runtime)?;
    match connection
        .begin_attach(target)
        .map_err(CliError::from_runtime)?
    {
        AttachTransition::Upgraded(upgrade) => {
            let (stream, initial_bytes) = upgrade.into_parts();
            attach_terminal_with_initial_bytes(stream, initial_bytes)
                .map_err(CliError::from_runtime)
        }
        AttachTransition::Rejected(response) => Err(CliError::from_runtime(format!(
            "attach rejected: {response:?}"
        ))),
    }
}

/// Ensures the daemon is reachable at `socket`, auto-starting it through the
/// shared SDK launch path when absent. This is the same auto-start logic the
/// GUI uses, so both frontends resolve the daemon identically.
fn ensure_daemon_running(socket: &Path) -> Result<(), CliError> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(CliError::from_runtime)?;
    runtime
        .block_on(async {
            Terminal::builder()
                .unix_socket(socket.to_path_buf())
                .connect_or_start()
                .await
        })
        .map(|_| ())
        .map_err(CliError::from_runtime)
}

fn parse_session(value: &str) -> Result<SessionName, CliError> {
    SessionName::new(value).map_err(|error| CliError::user(error.to_string()))
}

/// 启动栏选了专家时（pane 环境里的 `BERTH_LAUNCH_INPUTS`）：专家名。规矩放专家提示词或项目 AGENTS.md。
fn expert_line() -> Option<String> {
    let inputs: serde_json::Value =
        serde_json::from_str(&std::env::var("BERTH_LAUNCH_INPUTS").ok()?).ok()?;
    let expert = berth_tool_core::paths::launch_expert_any(&inputs)?;
    Some(format!("- 你是专家 `{expert}`\n"))
}

#[cfg(test)]
mod tests {
    use super::guide::{documented_commands, parse_documented};
    use super::{project_label, Cli, Command, TerminalCommand};
    use clap::Parser;

    #[test]
    fn project_scope_is_split_only_for_project_commands() {
        let split = |line: &str| {
            let (project, args) =
                super::split_project_scope(line.split(' ').map(Into::into).collect());
            let args = args
                .iter()
                .map(|arg| arg.to_string_lossy().into_owned())
                .collect::<Vec<_>>();
            (project, args.join(" "))
        };
        assert_eq!(
            split("berth -L s project codeg knowledge search x"),
            (Some("codeg".into()), "berth -L s knowledge search x".into())
        );
        assert_eq!(
            split("berth project . session ls"),
            (Some(".".into()), "berth session ls".into())
        );
        assert_eq!(
            split("berth project . member ls"),
            (Some(".".into()), "berth member ls".into())
        );
        // 项目自己的子命令、非项目级命令、出现在参数里的 project 都不改写。
        for line in [
            "berth project ls",
            "berth project codeg terminal ls",
            "berth knowledge search project x session",
        ] {
            assert_eq!(split(line), (None, line.into()));
        }
    }

    /// Agent 与用户能看到的说明里每条命令都必须能被当前 CLI 解析：改了命令没改说明，这里失败。
    #[test]
    fn documented_commands_parse() {
        const SOURCES: &[(&str, &str)] = &[
            ("plugins.md", include_str!("plugins.md")),
            ("main.rs", include_str!("main.rs")),
            ("tools/describe.rs", include_str!("tools/describe.rs")),
        ];
        let mut checked = 0;
        let mut invalid = Vec::new();
        for (file, text) in SOURCES.iter().copied().chain(berth_tool_core::builtin::skill_files()) {
            for command in documented_commands(text) {
                checked += 1;
                if let Err(error) = parse_documented(&command) {
                    let reason = error.lines().next().unwrap_or_default().to_owned();
                    invalid.push(format!("{file}: {command}\n    {reason}"));
                }
            }
        }
        let long_about = super::LONG_ABOUT
            .lines()
            .map(str::trim)
            .filter(|line| line.starts_with("berth "))
            .map(|line| line.split("  ").next().unwrap_or(line).to_owned());
        for command in long_about {
            checked += 1;
            if let Err(error) = parse_documented(&command) {
                invalid.push(format!("LONG_ABOUT: {command}\n    {error}"));
            }
        }
        assert!(checked > 20, "only {checked} documented commands found");
        assert!(
            invalid.is_empty(),
            "{} documented commands no longer parse:\n{}",
            invalid.len(),
            invalid.join("\n")
        );
    }

    #[test]
    fn project_label_uses_the_last_non_empty_path_component() {
        assert_eq!(project_label("/home/user/projects/berth/"), "berth");
        assert_eq!(project_label("C:\\work\\berth"), "berth");
        assert_eq!(project_label(""), "-");
    }

    #[test]
    fn invalid_json_mode_arguments_have_one_machine_error() {
        let args = [
            "berth",
            "terminal",
            "capture",
            "--target-ref",
            "v1.ref",
            "--lines",
            "invalid",
            "--json",
        ];
        let error = Cli::try_parse_from(args).expect_err("invalid CLI input");
        let value: serde_json::Value =
            serde_json::from_str(&super::clap_error_json(&error)).unwrap();
        assert_eq!(value["error"]["kind"], "invalid_params");
        assert!(value["error"]["message"].as_str().is_some());
    }

    #[test]
    fn terminal_runtime_failure_preserves_the_json_error_contract() {
        let error = super::terminal_runtime_error(std::io::Error::other("synthetic failure"), true);
        assert_eq!(error.exit_code, super::EXIT_REJECTED);
        let value: serde_json::Value =
            serde_json::from_str(error.json_message.as_deref().unwrap()).unwrap();
        assert_eq!(value["error"]["kind"], "rejected");
        assert!(value["error"]["message"]
            .as_str()
            .unwrap()
            .contains("synthetic failure"));

        let plain =
            super::terminal_runtime_error(std::io::Error::other("synthetic failure"), false);
        assert_eq!(plain.exit_code, super::EXIT_REJECTED);
        assert!(plain.json_message.is_none());
    }

    #[test]
    fn terminal_send_parses_hyphenated_text_as_literal_input() {
        for literal in ["-n", "--json", "第一行\n第二行🌍"] {
            for json in [false, true] {
                let mut args = vec![
                    "berth",
                    "terminal",
                    "send",
                    "--target-ref",
                    "v1.ref",
                    "--text",
                    literal,
                ];
                if json {
                    args.push("--json");
                }
                let cli = Cli::try_parse_from(args).expect("literal text must parse");
                match cli.command {
                    Command::Terminal {
                        command:
                            TerminalCommand::Send {
                                text,
                                key,
                                json: parsed_json,
                                ..
                            },
                        ..
                    } => {
                        assert_eq!(text.as_deref(), Some(literal));
                        assert!(key.is_none());
                        assert_eq!(parsed_json, json);
                    }
                    _ => panic!("expected terminal send"),
                }
            }
        }
    }

    #[test]
    fn terminal_ls_accepts_project_by_id_or_name_and_keeps_list_alias() {
        for command in ["ls", "list"] {
            assert!(Cli::try_parse_from(["berth", "terminal", command, "--json"]).is_ok());
            for project in ["2", "codeg"] {
                let args = ["berth", "terminal", command, "--project", project, "--json"];
                assert!(Cli::try_parse_from(args).is_ok());
            }
        }
    }

    #[test]
    fn capture_and_send_take_short_or_long_target() {
        for args in [
            vec!["berth", "terminal", "capture", "-t", "codeg:3"],
            vec!["berth", "terminal", "capture", "--target", "codeg:3"],
            vec!["berth", "terminal", "capture", "--target-ref", "v1.abc"],
            vec!["berth", "terminal", "send", "-t", "5:3", "--text", "hi"],
        ] {
            assert!(Cli::try_parse_from(args).is_ok());
        }
    }

    #[test]
    fn terminal_create_requires_explicit_project() {
        assert!(
            Cli::try_parse_from(["berth", "terminal", "create", "--project", "2", "--json",])
                .is_ok()
        );
        for args in [
            vec!["berth", "terminal", "create", "--json"],
            vec!["berth", "terminal", "new", "--project", "2"],
        ] {
            assert!(Cli::try_parse_from(args).is_err());
        }
        // shell 也可带 --cwd（项目内校验在 create 执行时做，不在解析层）。
        assert!(Cli::try_parse_from([
            "berth",
            "terminal",
            "create",
            "--project",
            "2",
            "--cwd",
            "/tmp",
        ])
        .is_ok());
        assert!(Cli::try_parse_from(["berth", "terminal", "create", "--project", "codeg"]).is_ok());
        // 不建项目之外的裸会话：tmux 风格的 new-session / kill-session 已移除。
        assert!(Cli::try_parse_from(["berth", "new-session", "-s", "legacy", "-d"]).is_err());
    }

    #[test]
    fn terminal_create_provider_flags_require_agent_and_provider() {
        let base = ["berth", "terminal", "create", "--project", "2"];
        let parse = |extra: &[&str]| {
            Cli::try_parse_from(base.iter().chain(extra).copied().collect::<Vec<_>>())
        };
        assert!(parse(&["--agent", "demo", "--provider-id", "3", "--model-id", "m"]).is_ok());
        assert!(parse(&["--agent", "demo", "--provider-id", "3"]).is_ok());
        assert!(parse(&["--provider-id", "3"]).is_err());
        assert!(parse(&["--agent", "demo", "--model-id", "m"]).is_err());
        assert!(parse(&["--agent", "demo", "--provider-id", "0"]).is_err());
    }

    #[test]
    fn capture_rejects_document_range_flags() {
        assert!(Cli::try_parse_from([
            "berth",
            "terminal",
            "capture",
            "--target-ref",
            "v1.ref",
            "--offset",
            "1",
        ])
        .is_err());
    }

    #[test]
    fn current_workspace_commands_replace_legacy_pane_commands() {
        // 当前文件只经 MCP berth_list，不再有 CLI 入口。
        assert!(Cli::try_parse_from(["berth", "project", "current-file"]).is_err());
        assert!(Cli::try_parse_from(["berth", "terminal", "current"]).is_err());
        assert!(matches!(
            Cli::try_parse_from([
                "berth",
                "terminal",
                "send",
                "--target-ref",
                "v1.ref",
                "--text",
                "Enter"
            ])
            .unwrap()
            .command,
            Command::Terminal {
                command: TerminalCommand::Send { text: Some(_), .. },
                ..
            }
        ));
        assert!(Cli::try_parse_from(["berth", "send-keys", "-t", "work", "Enter"]).is_err());
        assert!(Cli::try_parse_from(["berth", "capture-pane", "-t", "work"]).is_err());
    }

    #[test]
    fn terminal_subcommands_accept_device_flag_and_encode_remote_args() {
        let cases: Vec<(&[&str], Vec<&str>, bool)> = vec![
            (
                &["berth", "terminal", "--device", "macmini", "ls", "--project", "codeg", "--json"],
                vec!["ls", "--project", "codeg", "--json"],
                false,
            ),
            (
                &["berth", "terminal", "ls", "--device", "macmini"],
                vec!["ls"],
                false,
            ),
            (
                &["berth", "terminal", "--device", "gpu-box", "create", "--project", "app", "--agent", "claude", "--json"],
                vec!["create", "--project", "app", "--agent", "claude", "--json"],
                false,
            ),
            (
                &["berth", "terminal", "--device", "gpu-box", "capture", "-t", "app:1", "--lines", "80"],
                vec!["capture", "-t", "app:1", "--lines", "80"],
                false,
            ),
            (
                &["berth", "terminal", "--device", "gpu-box", "send", "-t", "app:1", "--text", "ls", "--key", "Enter"],
                vec!["send", "-t", "app:1", "--text", "ls", "--key", "Enter"],
                false,
            ),
            (
                &["berth", "terminal", "--device", "gpu-box", "close", "-t", "app:1", "--json"],
                vec!["close", "-t", "app:1", "--json"],
                false,
            ),
            (
                &["berth", "terminal", "--device", "gpu-box", "attach", "-s", "app"],
                vec!["attach", "-s", "app"],
                true,
            ),
        ];

        for (argv, expected_remote, expected_interactive) in cases {
            let cli = Cli::try_parse_from(argv).expect("parse terminal --device");
            match cli.command {
                Command::Terminal {
                    device: Some(_),
                    command,
                } => {
                    let (remote_args, interactive) = super::build_remote_terminal_args(&command);
                    let expected: Vec<String> =
                        expected_remote.into_iter().map(str::to_owned).collect();
                    assert_eq!(remote_args, expected);
                    assert_eq!(interactive, expected_interactive);
                }
                other => panic!("expected Command::Terminal with device, got {other:?}"),
            }
        }
    }

    #[test]
    fn source_capture_cli_parses_defaults_and_all_flags() {
        let default_cli =
            Cli::try_parse_from(["berth", "source", "capture"]).expect("parse default capture");
        match default_cli.command {
            Command::Source {
                command:
                    super::SourceCommand::Capture {
                        target,
                        folder,
                        no_archive,
                        no_images,
                        no_dedup,
                        note_id,
                        base_rev,
                        on_conflict,
                        json,
                    },
            } => {
                assert_eq!(target, "active");
                assert!(folder.is_none());
                assert!(!no_archive);
                assert!(!no_images);
                assert!(!no_dedup);
                assert!(note_id.is_none());
                assert!(base_rev.is_none());
                assert!(on_conflict.is_none());
                assert!(!json);
            }
            other => panic!("expected Command::Source Capture, got {other:?}"),
        }

        let full_cli = Cli::try_parse_from([
            "berth",
            "source",
            "capture",
            "--target",
            "browser:t9",
            "--folder",
            "reading/rust",
            "--no-archive",
            "--no-images",
            "--no-dedup",
            "--note-id",
            "note-123",
            "--base-rev",
            "4",
            "--on-conflict",
            "update",
            "--json",
        ])
        .expect("parse full capture flags");
        match full_cli.command {
            Command::Source {
                command:
                    super::SourceCommand::Capture {
                        target,
                        folder,
                        no_archive,
                        no_images,
                        no_dedup,
                        note_id,
                        base_rev,
                        on_conflict,
                        json,
                    },
            } => {
                assert_eq!(target, "browser:t9");
                assert_eq!(folder.as_deref(), Some("reading/rust"));
                assert!(no_archive);
                assert!(no_images);
                assert!(no_dedup);
                assert_eq!(note_id.as_deref(), Some("note-123"));
                assert_eq!(base_rev, Some(4));
                assert_eq!(on_conflict.as_deref(), Some("update"));
                assert!(json);
            }
            other => panic!("expected Command::Source Capture, got {other:?}"),
        }

        // 验证 --help 正常渲染所有核心参数
        let help_err = Cli::try_parse_from(["berth", "source", "capture", "--help"])
            .expect_err("help should return DisplayHelp");
        assert_eq!(help_err.kind(), clap::error::ErrorKind::DisplayHelp);
        let help_text = help_err.to_string();
        for flag in [
            "--target",
            "--folder",
            "--no-archive",
            "--no-images",
            "--no-dedup",
            "--note-id",
            "--base-rev",
            "--on-conflict",
            "--json",
        ] {
            assert!(help_text.contains(flag), "missing {flag} in help output");
        }
    }
}
