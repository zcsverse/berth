# Berth Hub 轻量同步与按需读取

## 1. 知识库和个人待办

入网后，人和 Agent 共用 Hub 中的知识和个人待办。知识写标题和 Markdown；待办可只写标题，也可补充正文、打卡记录或日期。项目执行任务、群组不变。断网不等于退网。

未入网时知识和待办存在本机库 `<数据目录>/hub/hub_sync.db`，这也是本机运行 `berth hub start` 时默认打开的文件，所以这台设备成为 Hub 后内容直接可用。作为成员加入其他 Hub 后，首次同步把本机库逐条并入（只新建，已有的跳过），然后把本机库目录改名为 `hub.merged-<时间>` 存档，不再自动启用。退网前先补齐正文、把知识和待办写回本机库再退出；有正文没同步到本机时会提示条数，确认后才退出（CLI 用 `berth mesh leave --force`）。

### 一次性导入

桌面端打开 **设备 → 组网 → 导入知识和待办**，核对目标 Hub、数量和大小后确认。共享范围是该 Hub 的已授权成员，不只本机。每台有旧文件的设备分别操作。也可以用 CLI：

```sh
berth hub import-local --dry-run --json
berth hub import-local --confirm
```

默认仅盘点，CLI 可用 `--source-dir` 指定迁移根目录。扫描实例数据目录下的 `spaces/<数字 ID>/knowledge/`、旧 `knowledge/` 和 `personal/*.md`。不上传项目任务、隐藏文件、软链接、疑似敏感文件名或大于 1 MiB 的文件；不扫描 memory、experts 和附件目录。排除规则不能识别正文中的秘密，确认前请核对内容范围。原文件只作备份，不再双向同步。

按设备身份、相对路径和类型标识来源。不同设备或路径的同名笔记不互相覆盖。每批最多 100 条且请求不超过 8 MiB。中断后重跑，已创建、已修改和已删除的来源均跳过。导入后修改旧文件不会更新 Hub。未入网时同样可以导入，写进本机库。

### 缓存和冲突

- Hub 同一事务更新记录版本 `revision` 和全局游标 `seq`。客户端先追平轻量目录，在线接收 SSE，断线重连按游标补缺。
- `hub_sync_text.db` 是 Hub 知识和待办的派生 SQLite 缓存。按会话、资源和版本读取；后台分批补齐缺少的正文，打开未缓存的笔记可按需读取。已有缓存不因换页、重启或断网重传。版本变化使旧正文失效，删除、退网、换网、确认撤权时清除对应缓存。离线只读已缓存内容，不承诺未缓存条目可读。
- 写入必须在线，带 `base_rev`，版本不符返回冲突，不静默覆盖。打卡设置目标日状态，不合并整个日期集合。其他资源仍按需读取并走有界 LRU。

## 2. 接口与核心命令

### Hub HTTP / SSE 接口（均需 `Authorization: Bearer <device_credential>`）
- `GET /hub/sync/changes?since_seq=<u64>&kind=<optional>&limit=<optional>`：增量拉取轻量目录（不含 `body`）。
- `GET /hub/sync/items/<kind>/<id>?if_none_match_rev=<optional>`：按需读取完整条目或返回 `304 Not Modified`。
- `PUT /hub/sync/items/<kind>/<id>`：乐观锁新建或更新，`updated_by` 强制绑定认证设备 `node_id`。
- `DELETE /hub/sync/items/<kind>/<id>?base_rev=<u64>`：乐观锁软删除墓碑。
- `POST /hub/sync/read`、`POST /hub/sync/import`：批量读取正文、仅新建导入；旧 Hub 不支持时退回单条请求。
- `POST /hub/sync/chunks/missing`、`GET` / `PUT /hub/sync/chunks/<sha256>`：大条目的内容块（见 §10）。
- `GET /hub/sync/events`：SSE 实时轻量变更推送流（`event: change` / `event: lagged`）。

### `berth-core` 核心命令与前端 `src/lib/transport/hub-sync.ts`
- `hub_sync_status` → `hubSyncStatus()`：查询连接态、只读态、`lastSeq` 与 LRU 缓存统计。
- `hub_sync_list` → `hubSyncList(kind?)`：列出本地轻量目录（离线可用）。
- `hub_sync_get_item` → `hubSyncGetItem(kind, id)`：优先读取匹配版本的文本缓存，其他资源按需读取。
- `hub_sync_put_item` → `hubSyncPutItem(...)`：乐观锁直写，透传 `conflict`。
- `hub_sync_delete_item` → `hubSyncDeleteItem(...)`：乐观锁软删除，透传 `conflict`。
- `hub_sync_refresh` → `hubSyncRefresh()`：手动重读入网凭据并触发一次增量追平。
- 领域扩展命令：`hub_sync_list_shared_folders`、`hub_sync_set_folder_shared`、`hub_sync_import_local_assets`、`hub_assets_state`（见 §6）。
- 事件通道：`hub-sync://change`、`hub-sync://catalog-synced`、`hub-sync://status`。

---

## 3. 公共资源 Schema

| `kind` | 稳定 `id` | `meta`（随目录流推送，不含正文） | `body`（按需读取） |
|---|---|---|---|
| `device_project` | `<node_id>:<sha256(canonical_path)[..16B]>` | `name`, `nodeId`, `deviceName`, `gitRemote?`（脱敏）, `updatedAt` | `path`, `folderId?`, `projectId?`, `branch?`（仅对显式勾选共享的本机目录由 `reconcile_local_device_projects` 幂等对齐，未变化 0 请求；源码与文件树不进 Hub，点击经既有隧道直达原节点） |
| `todo` | UUID 或稳定导入 ID | `title`, `kind`, `due`, `done` | `markdown`, `log` |
| `knowledge` | `note_<uuid>` 或稳定导入 ID | `title`, `tags?`, `folder?`, `excerpt?` | `markdown` |
| `task` | 旧共享任务 ID | 保留历史协议 | 无独立共享任务入口，不与个人待办混用 |
| `plugin` | 插件 id | `version`, `berth`（`engines.berth`）, `sha256`, `size`, `enabled` | `archive`（插件包 `tar.gz` 的 base64）或 `chunked`，见 §5 |
| `plugin_previous` | 插件 id | 同上 | 被覆盖或删除前的那一版 |
| `provider` | `provider_<uuid>` | `name`, `providerType`, `baseUrl?`, `enabled`, `updatedAt` | 完整配置，含明文 `api_key`，见 §4 |
| `expert`、`prompt`、`skill`、`mcp` | 资产 id | `contentHash` 等摘要 | 配置与文件内容 |
| `provider_subscription` | 服务商的 `provider_<uuid>`，或 `login:<agent>` | — | 订阅、续期与重置卡，见 §7 |
| `setting` | `provider_alert_prefs`、`language` | — | 提醒与免打扰设置、界面语言，见 §7 |
| `quick_message` | `message_<uuid>` | — | `title`、`content`、`sortOrder`，见 §7 |
| `account_usage` | `<agent>:<账号摘要>` 或 `provider:<provider_uuid>` | `planType`, `windows`, `updatedAt`, `device`, `providerRevision?` | 空，见 §8 |
| `plugin_data` | `<插件 id>:<sha256(entry)[..16B]>` | `plugin`, `entry`（数据目录下的相对路径）, `contentHash`, `modifiedAt` | `text`（单个文件）或 `files` / `archive` / `chunked`（目录），见 §9 |
| `device_file` | `<node_id>:<sha256(path)[..16B]>` | `path`（资料目录里的相对路径）, `size`, `modifiedAt` | `chunked`，见 §11 |

---

## 4. 谁能改什么

守望节点按数据类型统一判断写权限，唯一来源是 `berth_mesh::protocol::SyncKind::write_access`，单条写、删与批量导入共用；读取对全部成员开放。

| 类别 | 类型 | 谁能写 |
|---|---|---|
| 共享配置 | `provider`、`expert`、`plugin`、`prompt`、`skill`、`mcp`、`provider_subscription`、`setting`、`quick_message`，以及没有登记的类型 | 管理端 |
| 共享内容 | `knowledge`、`todo`、`account_usage`、`plugin_data` | 每台设备 |
| 设备上报 | `device_project` 与其他 `device_*` | 每台设备只能写 `<自己的 node_id>:` 开头的；管理端可以删 |
| 守望节点自管 | `plugin_previous` | 谁都不能直接写 |

- 管理端与能否操作其他设备是同一个身份。第一台由守望节点上的 `berth hub controller <NodeId>` 授予；之后任一管理端可在「组网」弹窗里改其他设备的角色
  （`PUT /hub/devices/<NodeId>/controller`），改不了自己的，免得撤掉最后一台。一台都没授权时，共享配置谁也改不了。
- 没权限返回 `403`，凭据仍有效。批量导入里有一条没权限就整批拒绝。
- `GET /hub/sync/changes` 的 `can_configure` 告诉请求方自己能不能改共享配置，`hub_sync_status` 以 `canConfigure` 透出。角色变化时守望节点（最迟 5 秒）给已连上的设备推一次 `lagged`，对方重新追平时拿到新角色。旧版守望节点没有这个字段，也不拦写入（`hub_sync_status` 的 `enforcesAccess` 为 `false`）。
- 普通设备：共享的服务商只读（`ModelProviderInfo.read_only`），不能新建和导入；本机原有、没上传过的服务商和专家等留在本机，不自动上传，成为管理端后才并入。
- 服务商的本机行自带 `hub_id` 与 `hub_revision`，由 `model_provider/hub_sync.rs` 对齐，内容整份以守望节点为准。写入带版本号，别处先改过就拒绝，换成新内容后再改。换了守望节点或退网时由 `hub_cache.rs` 清掉对应关系，改归本机。
- 第一次把本机的对应到守望节点时，守望节点上缺密钥而本机有的，管理端补上去，普通设备保持原样等补齐，不拿空的清掉本机的。

服务商配置（含 API Key）以明文存在守望节点，所有成员都能读到：能拿到守望节点数据目录或任一成员设备的人就能拿到 Key。各设备写入本机后 Key 经 `keyring_store` 保存，模型请求由各设备直连厂商，守望节点不转发。官方登录的凭证不同步。

---

## 5. 组网共用的插件

插件的权威副本在守望节点，会在每台设备上执行，所以写入规则比其他资源严：

- 写权限见 §4；`plugin` 与 `plugin_previous` 都不接受批量导入。
- 覆盖或删除 `plugin` 时，守望节点在同一事务里把原来那版转存为 `plugin_previous`，每个插件只留一版。正文没变（只改了启用状态）不转存。
- `403` 表示凭据有效但没有权限，客户端照常在线；只有 `401` 才表示凭据失效并清除缓存。
- `GET /hub/status` 的 `plugin_store` 为 `true` 才能当插件来源。旧版守望节点没有这个字段，也不拦普通设备写入，客户端拒绝往上传。
- 超过 1 MiB 的包分块传（§10）。守望节点是旧版时整包放在正文里，上限约 5.9 MB。

各设备的 `tools/<id>/` 是缓存，由宿主（桌面或 `berth serve`）在目录有变化时对齐：

- `plugins.json` 条目里的 `hub`（包的 `sha256`）表示这个插件归守望节点管；没有它的是本机自管的，不动。归守望节点管的在本机不能单独更新、停用、删除：管理端在设置 → 工具里做这些操作时直接写守望节点，全网生效；普通设备只读，也不单独装插件。
- 下载后先核对 `sha256`（分块的逐块核对），在 staging 里解开、校验（`id`、清单、`engines.berth`、只收普通文件），再整目录换掉；失败时旧的继续用，1 分钟起翻倍重试，最长 1 小时。
- 第一次接管本机自管的同名插件：内容相同就直接接管，否则原目录先移到 `$BERTH_HOME/backups/plugins/`。
- `meta.berth` 高于本机 Berth 版本的那版不下载，保留现有的；升级 Berth 后补上。
- 守望节点上删掉的（墓碑）本机跟着删；退网或换了守望节点后，文件留着、改归本机自管。
- 插件目录里有被 git 跟踪的 `tool.json`（开发时指向源码仓库）时整个跳过。
- 插件的设置在 `state/<id>`，不参与同步；数据按插件声明的 `sharedData` 共用（§9）。
- 换掉的缓存若在本机改过还没传上去，先移到 `$BERTH_HOME/backups/plugins/`。
- `meta.source` / `meta.rev` 是包的来源，有它任一管理端都能更新。本机路径和带账号的地址不写进去。
- 启动栏不列没装对应程序的 Agent（`AgentProfileSummary.program_installed` 为 `false`；没有 `install` 声明的照常列），设置里仍有完整列表和安装入口。

上传（`hub_plugins::publish_updates`，只在管理端、守望节点在线时）：

- 在设置里安装的，装完就传。守望节点上已经有的插件，本机改好后自动传，最晚约 1 分钟。守望节点上没有的不自动传：放不放进组网由人决定（设置里“发布到组网”，或 `berth tools push`）。
- 版本号要比守望节点上有过的都高（`meta.newest`，退回上一版后仍保留），所以退回不会被本机的新版顶掉；要再发就继续往上加。
- 版本号就是“改完了”的信号：源码仓库里的还要提交过，不在 git 里的要 1 分钟没再保存；页面源码比 `page/` 新、`berth tools check` 有问题的不传。
- 没传成的原因（含内容改了版本号没变）在列表里标出来：`ToolAssetSummary.notSynced`；入网后仍只在本机的标 `localOnly`。

---

## 6. 组网共用的专家、提示词、Skill、MCP 与用户的 Berth 规则

守望节点是正本，`$BERTH_HOME` 下的文件是缓存，由宿主对齐（`berth-core/src/hub_assets.rs`）：目录有变化、上线、在界面里改了专家时立即跑；编辑器、Agent 直接改文件的，停笔 2 秒后跑（`data_watch` 监视）；另外每分钟补查一次。

- 守望节点上更新了就换成它的；删了，本机也删。
- 管理端改、加、删文件都会传上去。整类目录一下子没了当作丢失，从守望节点补回，不当作删除。
- 普通设备改了共享的会换回来，自己加的留在本机。
- 慢线路上不挡别的：小的先走；超过 1 MiB 的（本机大小或 `meta.sizeBytes`）停笔 1 分钟后才传，一次一条，没传成的从 1 分钟起翻倍重试，最长 15 分钟。
- 两边都改过时以守望节点为准。凡是被换掉、删掉的本机独有内容，先移到 `$BERTH_HOME/backups/hub/<时间>/`。
- 目录里没有的条目，向守望节点核实过才删本机的：凭据失效、切换会话时目录是空的。离线时不动。
- 对应到哪一版记在 `$BERTH_HOME/state/hub-assets.json`；换了守望节点就作废重新对应，退网后文件留着、改归本机。
- 随程序内置的（`berth_tool_core::builtin`）跟着程序更新，不同步。用户对它们的补充放在 `$BERTH_HOME/guides/*.md`（kind `guide`），照提示词的办法同步。
- Skill 与 MCP 脚本遵守目录自带的 `.gitignore`（登录状态、个人数据靠它排除），另外总是跳过 `.env`、虚拟环境、`node_modules`、`.git`、编译产物；软链接不同步。1 MiB 以内的纯文本存成 `files`，其余打包成 `archive`（tar.gz 的 base64）；更大的分块（`chunked`，§10）。内容超过 64 MB 的留在本机，界面上写明原因。
- MCP 配置里的本机路径存成 `${BERTH_HOME}/`、`${HOME}/`，启动时展开。
- 界面经 `hub_assets_state` 得知能不能改、哪些是共享的、哪些只在本机、哪些没同步成和原因；有变化时推送 `experts` 主题。

---

## 7. 组网共用的订阅记录、提醒设置、界面语言与快捷指令

守望节点是正本，数据库里带 `hub_revision` 的行是缓存（`berth-core/src/hub_settings.rs`）。没加入组网时只用本机的。

- 改动先写守望节点，没写成就把本机退回去；别处先改过时不覆盖，换成新内容并报错。
- 目录有变化、上线时把守望节点的内容整份拿到本机，另外每 5 分钟补跑一次；守望节点上删了的，核实过才删本机的。
- 普通设备只读，自己原有的快捷指令留在本机、照常能改；成为管理端后并入。
- 订阅在本机按服务商的本机编号存，在守望节点按服务商的 `hub_id` 存，各设备编号不同也对得上；服务商删除时订阅一起删。
- 官方登录的订阅记录按 `login:<agent>` 共用，登录凭证不同步。

---

## 8. 组网共用的账号额度

同一账号在守望节点上只有一条，哪台设备查到更新的就写上去（`berth-core/src/model_provider/usage_share.rs`）。

- 只传套餐、窗口（已用、余额、重置时间）、更新时间和上报设备名；账号用不可还原的摘要区分，不传凭证、邮箱、账号编号。
- 内容都在 `meta` 里，随目录推送，收到就换进本机缓存。要联网才能查的，5 分钟内有设备查过就直接用；手动刷新照常联网。
- 数字变了至少隔 1 分钟、没变隔 4 分钟才再写。设备时钟快了时，时间按守望节点收到的时刻封顶。
- 账号来自插件的 `usageAccount` 声明（见 `docs/agent-contracts.md`）；说不准属于哪个账号的本机记录不上报。
- 服务商余额按服务商的 `hub_id` 共用，带上查询时的配置版本：换过密钥后旧余额不再算数；服务商删除时一起删。
- 登录账号的额度由后台服务每 5 分钟读一次，没有窗口打开的设备也会上报；服务商余额只由开着窗口的设备查。
- 状态栏图标只有本机登录的账号和钉住的服务商；其他设备上的账号列在点开的弹层里，设置 → 模型服务商对应的登录凭证里也有。
- 「会话用量」里的额度由会话所在的设备给出。
- 30 天没更新的自动清掉。Token 用量统计不共用。

---

## 9. 组网共用的插件数据

插件在 `tool.json` 用 `sharedData` 声明的条目（`plugin-architecture.md` §4.4），如翻译收藏、搜索记录。每台设备都能改，由 `hub_plugin_data.rs` 逐条对齐：

- 一边改了就换到另一边；删除也会传开。
- 两边都改过同一条：按文件修改时间留下后改的，另一份放进 `backups/hub/<时间>/state/<插件>/`。一边删了、另一边改过的，保留改过的。
- 离线时照常读写，连上后补传。界面里跑完插件脚本立即对齐；Agent 在终端里写的，停笔 2 秒后对齐，另外每 60 秒补查一次。
- 对应到哪一版记在 `state/<插件>/.hub-shared.json`，跟数据放在一起：数据目录丢了，记录也没了，会从守望节点补回来，不当成用户删光了数据。
- 只有装了这个插件的设备才存一份。退网后数据留在本机；重新加入时，退网期间别处删掉的条目移到备份里。
- 目录超过 1 MiB 时分块传（§10），超过 64 MB 不共享；单个文件上限约 8 MB。
- 搜索记录按各设备的 `RECORDS_RETENTION_DAYS` 清理，清掉就是删除，会传到所有设备：以最短的那台为准。

---

## 10. 大条目分块传输

`plugin`、`skill`、`mcp`、`plugin_data` 里超过 1 MiB 的，正文只放块清单：`{"chunked": {"size": …, "chunks": [{"hash", "size"}]}}`，内容打成不压缩的 `tar` 后按内容边界切块（平均 256 KB，最大 1 MB），每块压缩后单独传。实现在 `berth-mesh/src/sync_client/chunks.rs`。

- 上传前先问守望节点缺哪些块，只传缺的；下载时先用本机现有的旧内容拼，只取缺的。改大目录里的一个文件，两头都只传几块。
- 给终端让路（`berth-mesh/src/pace.rs`）：匀速地发，同时每 0.25 秒发一次小请求量延迟，变长就降速，没变长就慢慢加。下载由守望节点按请求里的 `?rate=`（每秒字节数）发。
- 每次传两块，每块在匀速发送之外有 1 分钟，失败原地重试两次。断了之后，传完的块不用重来：上传的留在守望节点，下载的留在内存（重启后重新下载）。
- 块按原文的 SHA-256 存在 `hub_sync.db` 的 `sync_chunks`，相同内容只存一份，两头都核对。写条目时守望节点核对引用的块都在。没有条目引用、一天没用过的块每天清一次。
- 守望节点在 `GET /hub/sync/changes` 里报 `chunks: true` 才用；旧版没有，照旧整条放在正文里。0.45 的设备读不了分块条目，会保留原来的那份，所以守望节点最后升级。
- 几 MB 的内容没传成时，先用一次小请求确认守望节点还在不在；在就不算断线，知识、待办照常能改。

---

## 11. 知识库原件

`$BERTH_HOME/knowledge-files/` 里的文件由所在设备自动传到守望节点（`berth-core/src/hub_files.rs`），最晚约 1 分钟；小的先传，一次一个。

- 每个文件只有所在设备能写（§4 设备上报），没有冲突。大小和修改时间没变就不传。
- 其他设备不提前下载：点开链接时取，放在 `<数据目录>/knowledge-cache/`，超过 1 GB 从最久没打开的清起。看过的断线也能打开；原件更新了，再打开时只取改过的块。
- 只走分块（§10）。守望节点是旧版、文件超过 128 MB 时不传，其他设备照旧从原设备取；知识库列表在引用它的文章上标出来，悬停看原因。
- 原设备上删了或改了名的：还有文章引用就在守望节点上留着，没人引用了才删。文章正文没补齐时先不删；整个资料目录不见了也不删。
- 守望节点磁盘可用不足 2 GB 时不再收内容块（`507`，含大的 Skill 和插件），知识、待办照常。
- 原件在守望节点上是明文，和知识正文一样。
