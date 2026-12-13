# Berth Hub 轻量同步｜代码审查与整改清单

2026-12-13 复核 · 基线：`2110b78d`。**暂不发布。** 本节是当前验收状态；下方 R01–R10 的勾选是首轮修复记录，不等于复验通过。行号以对应审查版本为准。

对照：[轻量同步 V1 PRD](hub-light-sync-prd.md) · [同步说明](../hub-light-sync.md) · [全局工作空间 PRD](global-workspace-prd.md)。本清单区分本次实现的问题与主动缩减的范围；未做故障注入的风险不视为已复现事故。

## 第二轮验收：先处理这 7 项

| 原问题 | 复核结论 | 后续 |
|---|---|---|
| R02、R03、R05、R07、R10 | 原整改目标通过 | 保留 UUID、原始字段合并、后端先订阅后追平、过期检测、损坏缓存隔离回归 |
| R01、R06、R08 | 部分通过 | 见 R17、R16、R15；引擎通过不等于界面通过 |
| R09 | 部分通过 | 可绑定项目并区分工作阶段；真实执行状态仍依赖统一任务模型，不应把阶段当作实时活动 |
| R04 | 未通过 | 见 R11（CLI 撤权路径）与 D05（资源级写权限边界待拍板） |

R11–R17 是上一轮发现，按本次提交重新定位。O01–O06 是新增优化或待复现风险。代码可证明的行为与推断的运行后果分开描述；未实际触发的风险不能写成数据事故。

### P0：发布前必须解决或确认边界

- [x] **R11 · 原 P0-01 / R04：CLI 撤权和运行中 Hub 的通知路径不一致**
  - [真实 CLI](../../src-tauri/terminal/cli/berth-cli/src/hub.rs#L285) 单独打开 HubStore；[现有测试](../../src-tauri/device/berth-mesh/tests/e2e_hub_sync.rs#L838) 调用 [HubServer::revoke_device](../../src-tauri/device/berth-mesh/src/hub/mod.rs#L199)，后者还发进程内通知。[SSE](../../src-tauri/device/berth-mesh/src/hub/api.rs#L487) 依赖该通知，且 [keepalive](../../src-tauri/device/berth-mesh/src/hub/api.rs#L498) 不复验数据库撤权状态、`revoked_rx` [Lagged 分支](../../src-tauri/device/berth-mesh/src/hub/api.rs#L494) 直接 `continue` 吞掉事件。新请求拒绝和已建流停止是两个验收点。
  - 验收：在隔离数据目录启动测试 Hub，用独立 CLI 进程撤销已连接测试设备；按 CLI 当前承诺，30 秒内旧订阅停止（含广播 lagged 场景复验），后续读写被拒，界面清空失效数据；正常断网仍能看允许的缓存。不得在真实组网做撤权实验。
  - **已修复**：`handle_sync_events` 增加 5s 定时凭据复验、新事件推送前复验与 `Lagged` 复验；补 E2E 回归 `r11_external_cli_store_revoke_drops_existing_sse_and_clears_cache`（独立 `HubStore::open` 跨连接撤权）通过。
- [x] **R12 · 原 P0-02：项目共享范围收口为显式勾选（已拍板）**
  - [查询](../../src-tauri/project/berth-project-core/src/service/folder_service.rs#L826) 覆盖未删除的目录，不只当前打开项；[自动对齐](../../src-tauri/core/berth-core/src/commands/hub_sync.rs#L165) 遍历符合条件的本地目录，分享名称、路径及仓库元数据。
  - **已拍板策略**：默认仅同步用户显式勾选的项目（提供“共享到 Hub”开关），不自动上传全机历史目录。验收：A 选共享、B 私有、C 仅历史存在；重启/重连后仅 A 出现在另一端，取消勾选后远端软删除且本地目录不受影响。同步更新使用说明。
  - **已修复**：新增 `hub_shared_folders.json` 白名单与 `hub_sync_list_shared_folders` / `hub_sync_set_folder_shared`，`reconcile_local_device_projects` 仅同步白名单项目，侧栏本机项目菜单提供“共享到 Hub / 取消共享到 Hub”开关；`berth-core` `commands::hub_sync` 8/8 通过。
- [x] **R13 · 原 P0-03：已配置 Hub 时本地入口被替代（已拍板）**
  - [任务页面](../../src/components/project-management/pages/berth-tasks.tsx#L48)和[知识侧栏](../../src/knowledge/pages/knowledge-sidebar.tsx#L227) 按 configured 二选一。已配置但离线时仍可能只能看 Hub 视图。
  - **已拍板策略**：在现有任务页和知识侧栏顶部增加“本机 / Hub 共享”来源切换（未配置 Hub 时不显示切换）。验收：未入网、在线、已配置但离线、撤权四态均能访问本机任务、个人提醒/打卡、归档与仓库知识；共享写入按状态禁用，断线时不把共享草稿误写入本机。
  - **已修复**：任务页在 `SidebarHeaderTabs` 追加“共享”页签（保留今天/待办/归档），知识侧栏在顶栏通过 `SidebarHeaderTabs` 切换“本机 / Hub 共享”，未配置 Hub 时不展示切换入口；ESLint 0 错误。

### P1：同步正确性与打开路径

- [x] **R14 · 原 P1-01：同路径重新添加可能持续冲突并误报成功**
  - [目录列表](../../src-tauri/device/berth-mesh/src/sync_client.rs#L658)过滤墓碑，[项目对齐](../../src-tauri/core/berth-core/src/commands/hub_sync.rs#L260)按新建传版本 0；[存储层](../../src-tauri/device/berth-mesh/src/hub/sync_store.rs#L310)仍保留删除版本。调用方丢弃 Applied/Conflict 差异，新增和删除统计均受影响。
  - 验收：添加→移除→重启→同路径明确重新注册，另一端只见一个有效实例；只有 Applied 计成功，冲突可诊断，不按最新版本强行覆盖或无授权复活。
  - **已修复**：新增 `HubSyncEngine::catalog_header` 读取含墓碑版本，显式重新共享时携带墓碑 `revision`；`ReconcileSummary` 新增 `conflicts` 严格区分 `Applied` / `Conflict`；`berth-core` 回归通过。
- [x] **R15 · 原 P1-02 / R08：同设备同名 checkout 被侧栏隐藏**
  - [侧栏](../../src/components/conversations/sidebar/sidebar-project-list.tsx#L290)按设备及小写名称排重，而不是按实例。改用统一的实例标识，名称只作展示，避免为了排重逐项下载正文。
  - 验收：同一设备两个不同路径均名为 backend，第一个已经显示时第二个仍可见；分别点击进入正确目录；加入后同一实例不重复。必须测渲染后的列表，不只测地址簿函数。
  - **已修复**：新增 `computeDeviceProjectItemId` 与 `filterUnshownHubRemoteProjects`，侧栏改按 `<node_id>:<sha256(path)[..16B]>` 精确排重（0 正文下载）；`hub-device-projects.test.ts` 8/8 通过。
- [x] **R16 · 原 P1-03 / R06：目录单调不代表正文单调（含 304 缓存缺失误判）**
  - [get_item 返回分支](../../src-tauri/device/berth-mesh/src/sync_client.rs#L875) 即便旧版本未写入缓存仍可能返回旧正文；[NotFound 分支](../../src-tauri/device/berth-mesh/src/sync_client.rs#L889) 直接移除当前记录；[NotModified 分支](../../src-tauri/device/berth-mesh/src/sync_client.rs#L837) 若请求在途期间本地缓存被淘汰或失效，会返回 `item: None` 被前端误判为条目不存在。调用方也需防止读 A、再读 B 时 A 的迟到响应覆盖 B。
  - 验收：延迟 V2 正文到 V3 通知之后、延迟 404 到新建成功之后、304 返回前清空本地正文缓存（应降级重拉完整正文而非返空）、删除后旧读返回、快速切换 A/B；页面、缓存和目录均不倒退，编辑草稿不被静默覆盖。不要无界重试。
  - **已修复**：`get_item` 增加目录版本单调保护（迟到旧正文绝不返回、至多 1 次有界降级重拉）、`NotFound` 不移除请求后新建条目、`304` 缓存缺失至多 1 次完整重拉；前端任务与知识视图增加 `openReqSeqRef` 防止快切 A/B 迟到响应覆盖。
- [x] **R17 · 原 P1-04 / R01：前端未覆盖完整会话代次**
  - [任务](../../src/components/hub-sync/hub-shared-tasks-view.tsx#L57)和[知识](../../src/components/hub-sync/hub-shared-knowledge-view.tsx#L45)依据 URL、节点和状态判断身份，不能区分同地址同节点更换凭据。部分 Hook 收到状态仅更新 status。
  - 验收：同地址、同节点换身份，延迟旧列表/详情返回。四类目录、已开详情、待定位项目和旧事件均不串域。仅传不透明会话代次，不向前端公开凭据摘要。
  - **已修复**：`HubSyncStatus` 新增不透明单调 `session_generation`（`sessionGeneration`），前端统一通过 `getHubSessionKey` 判定切域并在四类 Hook 与详情视图中切域清空旧数据与在途请求。

## 追加分析：6 个可独立验证的优化

按用户影响排序。前三项建议与关联修复一起验证，后两项性能工作先测量再决定是否改造。

| ID | 发现与影响 | 建议及验收 |
|---|---|---|
| O01 · P1 · 与 R14 同修（已修复） | [对齐逻辑](../../src-tauri/core/berth-core/src/commands/hub_sync.rs#L174)遇到目录不可访问即跳过，随后删除不在期望集合中的记录。磁盘暂时卸载可能被误判为用户取消注册，且引发 R14。 | 区分“未授权/已移除”和“暂不可用”。已通过 `temporarily_unavailable` 保护并在 `berth-core` 单测中模拟目录移走后恢复验证不误删。 |
| O02 · P1 · 与 R15 同修（已修复） | [打开共享目录](../../src/lib/hub-device-projects.ts#L282)提交目标路径，但[本机投影](../../src/components/conversations/sidebar/device-projects.tsx#L252)从主项目路径确定可见成员。首次直接选 worktree，主目录未显示时可能一直等不到目标。 | `shownDeviceFolders` 改为按 `mainFolderId(item)` 反查所属主项目并连同 worktree 成员加载；`pendingRemoteFocusRef` 增加 15s 超时、设备离线及切换项目自动取消；`hub-device-projects.test.ts` 通过。 |
| O03 · P1 · 与 R16/R17 同修（已修复） | [任务 Hook](../../src/lib/hub-tasks.ts#L450)、[项目 Hook](../../src/lib/hub-device-projects.ts#L343)、[知识 Hook](../../src/lib/hub-knowledge.ts#L470) 和 [服务商 Hook](../../src/lib/hub-providers.ts#L188) 均先读目录再订阅，慢快照还会整表替换；且服务商变更回调未做版本单调合并。后端 R05 修复不覆盖组件挂载空窗。 | 四类 Hook 统一改为先订阅就绪再拉取快照，并通过 `mergeCatalogSnapshotMonotonic` + `mergeSyncHeaderMonotonic` 按会话代次与 `(revision, seq)` 单调合并；`hub-sync.test.ts` 4/4 与 `e2e_hub_sync` 9/9 通过。 |
| O04 · P1 · 服务商重复操作与写保护 | [发布和应用按钮](../../src/components/hub-sync/hub-shared-providers-section.tsx#L46)未传已有共享 ID/本地 ID，后端分别走[新建 UUID](../../src-tauri/core/berth-core/src/commands/hub_sync.rs#L727)和[本地新建](../../src-tauri/core/berth-core/src/commands/hub_sync.rs#L823)；[删除命令](../../src-tauri/core/berth-core/src/commands/hub_sync.rs#L876) 缺省 `base_rev` 时仍静默读目录最新 rev 绕过乐观锁；[应用命令](../../src-tauri/core/berth-core/src/commands/hub_sync.rs#L835) 硬编码 `kind = "custom"` 丢失原始类型字段。 | 区分首次发布、更新已有、另存副本；重复应用可定位已导入目标；删除必须显式携带前端看到的 `base_rev`；导入保留原始 `provider_type` 等字段。同一配置连续操作两次不得意外新增或覆盖；不能按名称自动匹配凭据。 |
| O05 · P2 · 目录写放大与线程阻塞 | [每次推送](../../src-tauri/device/berth-mesh/src/sync_client.rs#L1314)可能在状态锁内复制、排序全目录，再[序列化并同步落盘](../../src-tauri/device/berth-mesh/src/sync_client.rs#L1395)；另 [Argon2 密钥派生](../../src-tauri/core/berth-core/src/commands/hub_sync.rs#L592) 直接在 Tokio 异步线程同步执行。低网络带宽不代表低本机 I/O 或低主线程开销。 | 用 1 万条目录、连续 100 次变更记录写入次数、字节、列表读取 P95。若瓶颈成立，合并持久化并缩短持锁区间；中断后游标不得领先于已保存目录，重连后可补齐；Argon2 移入 `spawn_blocking`。 |
| O06 · P2 · 重复扫描与漏更 | [目录追平与上线](../../src-tauri/core/berth-core/src/commands/hub_sync.rs#L81)均触发扫描；[跳过判据](../../src-tauri/core/berth-core/src/commands/hub_sync.rs#L240)只比元数据，不检查正文中的分支和目录引用变化。 | 每域最多一个对齐任务，期间变更保留末次补跑。明确 branch 是即时值还是注册时快照；若承诺实时，单独切分支后另一端可见新值；内容完全相同时不发写请求。 |

### 同步架构优化建议（待评审）

任务、知识库、服务商、项目地址簿应遵循相同的身份隔离、目录增量、版本单调性、缓存失效、订阅生命周期及冲突处理规则。优先复用现有 Hub Sync 引擎和 transport，不增加第二份权威目录。先让四类资源跑同一组切域、乱序、重连和冲突用例，再提取行为确实一致的逻辑。字段合并、权限、服务商导入和项目定位仍归各业务模块。

项目对齐区分正常在线、暂时不可用、已取消共享、已删除。暂时失联只改变可用性；取消共享不删除本地目录；删除须有明确依据。性能优化同时衡量网络流量、磁盘写入和读取延迟，不能只看传输量。

### 五批整改顺序（建议）

| 批次 | 工作项 | 交付判据 |
|---|---|---|
| 1 权限与兼容 | R11、R12、R13 | 真实 CLI 撤权生效，本地入口始终可达；R12 先确认共享策略。 |
| 2 项目注册与访问 | R14 + O01、R15 + O02 | 临时失联不误删，重新注册成功，同名目录和 worktree 均能准确打开。 |
| 3 同步一致性 | R16 + R17 + O03 | 四类资源切域不残留，乱序不回退，挂载期间不漏更新。 |
| 4 服务商体验 | O04 | 重复发布和应用不意外新增或覆盖配置。 |
| 5 性能优化 | O05 + O06 | 先采集基线，再对比写入量、扫描次数和读取延迟，复验中断恢复。 |

### 交接与证据

1. 按上表分批交接，相同文件由一位 Agent 串行维护。待确认的策略不阻塞其他独立修复。
2. 上次实际运行：Hub E2E 7、同步客户端 5、前端 20，共 32/32；对应提交前工作区，不作当前提交的实机验收证明。本次只核对已提交源码、文档链接与格式，未重跑业务测试。
3. 每项提交附：修复前反例、修复后相同用例、提交号、是否实机验证、遗留限制。双设备至少走一次“授权注册 → 首次打开 → 断线 → 重连 → 同路径重加 → 撤权”。按仓库验证纪律执行，不在用户真实数据上做破坏性演练。

---

## 首轮记录（2026-12-12，原基线 a389cd4a 加当时未提交改动）

已看到 SQLite 共享目录、版本校验、删除标记、增量追平、SSE、按需正文/304 和有界内存缓存，项目、任务、知识、服务商也各有前端入口。**目前交付的是轻量共享目录及编辑器，不是原任务系统的跨设备版。** 不应按四个入口存在就宣布完整 PRD 交付。

先修 P0 数据串域、覆盖和撤权问题，再修 P1 实时一致性和交互闭环。每项交付须补对应回归测试并记录提交、测试结果、未验证项。源码链接是证据入口，不是要求另起一套数据模型。

## P0｜发布前阻断

- [x] **R01 切换 Hub 或退网后，旧订阅和在途响应可能写入新目录**（静态时序风险）
  - 依据：[同步引擎](../../src-tauri/device/berth-mesh/src/sync_client.rs) 的 reset_for_hub、sync_once、spawn_background_loop。重置只比较 URL；已有 SSE 循环被唤醒时调用 sync_once，却仍持有旧 stream。另见 [runtime_bridge.rs](../../src-tauri/core/berth-core/src/commands/runtime_bridge.rs#L135) 入退网同时唤醒和另起同步。
  - 影响：A 退网或切到 B 后，A 的迟到事件可能污染目录、缓存与游标；同地址换身份也不能只看 URL。
  - 验收：A 与 B 使用同名同 ID 条目；切换时延迟 A 的增量、正文和 SSE。B 的视图、缓存与磁盘游标均不含 A 数据；同 URL 换身份及退网后也成立。切域取消旧流，提交响应前校验归属，前端清理已打开的旧详情。

- [x] **R02 服务商共享 ID 冲突可能静默覆盖其他设备的配置**（代码路径明确）
  - 依据：[发布入口](../../src/components/hub-sync/hub-shared-providers-section.tsx#L47) 不传共享 ID；[publish_provider_core](../../src-tauri/core/berth-core/src/commands/hub_sync.rs#L607) 默认以本地数据库行号生成 provider_<id>，再从目录取该 ID 当前版本提交。
  - 影响：两台设备的本机 ID 都为 1，第二台若已同步第一台目录，发布无关配置可能被当作合法更新；加密不能阻止记录被替换。
  - 验收：两台设备同本地 ID 发布不同服务商后并存；显式更新须有稳定共享 ID、用户看到的基准版本与对应授权。旧版本提交返回冲突，不能自动取最新版本代替用户确认。

- [x] **R03 修改共享任务可能丢失摘要、验收条件和扩展字段**（代码路径明确）
  - 依据：[任务编辑页](../../src/components/hub-sync/hub-shared-tasks-view.tsx#L96) 更新时只取标题、阶段、项目 ID 和 markdown；[updateSharedTask](../../src/lib/hub-tasks.ts#L261) 重建 meta，传入 body 时不读取原正文；[存储层](../../src-tauri/device/berth-mesh/src/hub/sync_store.rs#L339) 整条替换。
  - 验收：准备含 summary、acceptance、未知嵌套 meta/body 的任务，仅改标题或阶段，逐字段比对其余内容不变；版本冲突保留本地编辑。按原始完整数据做字段级修改，不能只合并已裁剪的前端 DTO。同步检查知识笔记同类写入。

- [x] **R04 撤权处理与仅凭入网身份读写的范围未闭环**（已见实现，权限范围待确认）
  - 依据：[Hub API](../../src-tauri/device/berth-mesh/src/hub/api.rs#L392) 认证设备后处理公共资源，SSE 在建立时认证；[get_item](../../src-tauri/device/berth-mesh/src/sync_client.rs#L704) 错误分支统一离线回退正文。轻量版有意信任同网设备，不等于退出信任后仍可继续订阅。
  - 验收：撤销已连接设备，旧流停止接收、新读写被拒，明确身份失效不能按普通断网继续回显受限缓存；真正网络中断仍可按离线策略读取。确认普通设备是否允许修改他人发布的项目/服务商；若仅限所有者，必须由后端执行。不能承诺收回已导出的密钥。

## P1｜同步可靠性与用户路径

- [x] **R05 首次追平与订阅之间可能漏最后一次更新**（时序风险）
  - 依据：[spawn_background_loop](../../src-tauri/device/berth-mesh/src/sync_client.rs#L864) 先拉后订；[handle_sync_events](../../src-tauri/device/berth-mesh/src/hub/api.rs#L453) 订阅实时广播，没有从客户端游标回放。恰好发生在空窗内且后续无新事件的更新不会触发缺口检测。
  - 验收：在拉取完成至订阅建立之间写入一条后保持静默；不手动刷新、不依赖下一条事件也能收敛。首次连接和断线恢复各验证一次。建议先订阅再补差并去重，或订阅成功后再按游标补齐。

- [x] **R06 迟到事件可能回滚新版本或使已删除记录重新出现**（时序风险）
  - 依据：[handle_pushed_change](../../src-tauri/device/berth-mesh/src/sync_client.rs#L975) 在检查是否推进游标前直接 apply_header，删除时移除记录；[任务订阅](../../src/lib/hub-tasks.ts#L357) 同样直接替换。并发快照、写回执、详情读取还需统一比较。
  - 验收：按 v3→v2、删除 v4→更新 v3、相同事件重复、全量快照晚于新写回执等顺序派发。目录、已开详情、缓存和重启后目录均不倒退；缺口补拉不漏其他记录。保留必要的删除版本依据，不只比较全局最大序号。

- [x] **R07 重连补齐目录后，已打开的正文可能仍显示旧版本**（静态风险）
  - 依据：[useSharedTasks](../../src/lib/hub-tasks.ts#L337) 的变更事件设置 staleDetailIds，但 catalog-synced 只刷新 headers；[任务视图](../../src/components/hub-sync/hub-shared-tasks-view.tsx#L142) 仅用 staleDetailIds 判定。需同时核对共享知识详情。
  - 验收：A 打开条目后离线，B 修改或删除，A 重连只收到目录追平事件。A 能识别过期/删除，未保存内容不能被静默覆盖，不能继续把旧正文当最新版；无正文时不额外整库下载。

- [x] **R08 “打开项目”未证明已真正切换至目标工作现场**（待运行时验证）
  - 依据：[openSharedDeviceProject](../../src/lib/hub-device-projects.ts#L180) 连接后调用 showDeviceProject 并返回路径；原设备页按钮（已迁至[项目侧栏](../../src/components/conversations/sidebar/sidebar-project-list.tsx#L343)） 未消费返回值做显式定位。canOpen 主要依据在线与节点匹配。现有单测未证明用户焦点已切换。
  - 验收：从另一个项目开始，目标已在侧栏和首次加入各测一次。点击后选中正确设备的目标目录，可直接读目标标识文件；离线、无权、目录失效不误开同名目录，给出可恢复结果。

- [x] **R09 共享任务与真实执行状态仍脱节**（与轻量版“真实状态”目标有差距）
  - 依据：[任务入口](../../src/components/project-management/pages/berth-tasks.tsx) 在本地任务与独立共享视图之间切换；[共享任务编辑器](../../src/components/hub-sync/hub-shared-tasks-view.tsx#L89) 新建只提交标题、阶段、正文，编辑仅沿用既有 projectIds。未见该页选择项目或读取关联实例的真实活动。
  - 验收：从界面新建无项目任务，绑定两个已注册项目，再解绑且保留同一 ID；手选阶段不代表正在运行。若本期不接执行事实，明确标为工作阶段，不能宣称实时执行。不得新增模型调用补状态。

- [x] **R10 初始化失败后使用固定临时目录，恢复路径不可靠**（代码路径明确）
  - 依据：[Core::new](../../src-tauri/core/berth-core/src/lib.rs#L75) 打开失败后切换至固定系统临时路径，并对二次失败使用 expect。该路径不再是原设备配置目录。
  - 验收：目录 JSON 损坏、无写权限、同机 dev 与正式实例并存时，单机功能仍能启动，不能共用临时状态；可丢弃的缓存应隔离重建，不能因缓存损坏丢失有效组网身份。遵循既有路径抽象。

## 范围决策｜不要混为本轮缺陷

| 编号 | 当前轻量版 | 完整 PRD 或需要的选择 |
|---|---|---|
| D01 | 在线直写、离线只读；正文是内存 LRU，目录持久化 | 确认是否接受阶段性只读，不能宣称重启后离线正文、离线草稿或待发队列已完成。 |
| D02 | 服务商配置加密分发，导入本机后直接调用；删除共享记录不清除已导入凭据 | 与中心代理、随时撤销调用权不同。确认允许凭据落到哪些设备，明确停用、轮换和本地副本处理。 |
| D03 | 设备项目地址簿，身份与节点和路径相关 | 不等于完整空间注册、逻辑项目与多实例、路径变化后的稳定身份。 |
| D04 | 轻量版明确排除跨机委派、群聊账本、思路树、复杂行动请求 | 长期团队和任务内临时协作均已确认，另排里程碑；本次不按缺陷追责，也不能标整体完成。 |
| D05 | Hub 同步写接口仅校验设备已入网，未按所有者隔离 `device_project` / `provider` 的修改与删除（承接首轮 R04 遗留确认项） | **已拍板（2026-12-13）**：个人多设备场景下同网设备默认互信，任意已入网设备均可改删共享资源，不在 V1 引入所有者鉴权；在 [使用说明](../hub-light-sync.md) 明确此安全边界。 |

## 首轮验证记录

- [x] git diff --check 通过（仅检查已跟踪的工作区差异，不覆盖未跟踪文件）。
- [x] 串行执行 pnpm vitest run 单文件：src/lib/hub-tasks.test.ts（3）、hub-device-projects.test.ts（4）、hub-providers.test.ts（2）、hub-knowledge.test.ts（3）、src/lib/transport/hub-sync.test.ts（3），共 **15/15 通过**。
- [x] 已完成 Rust 小 crate 验证（`berth-mesh` 28/28 含 [Hub E2E](../../src-tauri/device/berth-mesh/tests/e2e_hub_sync.rs)、`berth-core` `commands::hub_sync` 6/6）与前端全量单文件回归；待后续实机双设备联网走查。

**交给修复 Agent：** 按第二轮“五批整改顺序”（R11–R17、O01–O06）分批推进；动手前先确认 R12 与 D05 的产品策略边界，避免返工。每批先核对当前代码并补失败样例，再修复并记录验证证据。涉及同一同步引擎的条目（R14/R16/R17/O05）应串行维护。D 项先确认范围，不自行扩大功能或改动真实数据。遵守仓库 AGENTS.md 和 docs/verification.md。
