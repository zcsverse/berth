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
- `GET /hub/sync/events`：SSE 实时轻量变更推送流（`event: change` / `event: lagged`）。

### `berth-core` 核心命令与前端 `src/lib/transport/hub-sync.ts`
- `hub_sync_status` → `hubSyncStatus()`：查询连接态、只读态、`lastSeq` 与 LRU 缓存统计。
- `hub_sync_list` → `hubSyncList(kind?)`：列出本地轻量目录（离线可用）。
- `hub_sync_get_item` → `hubSyncGetItem(kind, id)`：优先读取匹配版本的文本缓存，其他资源按需读取。
- `hub_sync_put_item` → `hubSyncPutItem(...)`：乐观锁直写，透传 `conflict`。
- `hub_sync_delete_item` → `hubSyncDeleteItem(...)`：乐观锁软删除，透传 `conflict`。
- `hub_sync_refresh` → `hubSyncRefresh()`：手动重读入网凭据并触发一次增量追平。
- 领域扩展命令：`hub_sync_list_shared_folders`、`hub_sync_set_folder_shared`、`hub_sync_publish_provider`、`hub_sync_apply_provider`、`hub_sync_delete_provider`、`hub_sync_import_local_assets`。
- 事件通道：`hub-sync://change`、`hub-sync://catalog-synced`、`hub-sync://status`。

---

## 3. 公共资源 Schema

| `kind` | 稳定 `id` | `meta`（随目录流推送，不含正文） | `body`（按需读取） |
|---|---|---|---|
| `device_project` | `<node_id>:<sha256(canonical_path)[..16B]>` | `name`, `nodeId`, `deviceName`, `gitRemote?`（脱敏）, `updatedAt` | `path`, `folderId?`, `projectId?`, `branch?`（仅对显式勾选共享的本机目录由 `reconcile_local_device_projects` 幂等对齐，未变化 0 请求；源码与文件树不进 Hub，点击经既有隧道直达原节点） |
| `todo` | UUID 或稳定导入 ID | `title`, `kind`, `due`, `done` | `markdown`, `log` |
| `knowledge` | `note_<uuid>` 或稳定导入 ID | `title`, `tags?`, `folder?`, `excerpt?` | `markdown` |
| `task` | 旧共享任务 ID | 保留历史协议 | 无独立共享任务入口，不与个人待办混用 |
| `provider` | `provider_<id>` | `name`, `providerType`, `baseUrl?`（脱敏）, `models[]`, `enabled`, `updatedAt` | AEAD 加密信封 `{ v, alg, kdf, salt, nonce, ciphertext }` |

---

## 4. `provider` 端到端加密与零中转安全边界

- **加密机制**：使用信任设备间共享口令经 `Argon2id`（每条独立随机 16B `salt`）派生 32 字节密钥，采用 `AES-256-GCM`（每条独立随机 12B `nonce`）加密敏感载荷，并以 `berth:hub-sync:provider:<shared_id>` 作为 AAD 绑定防止跨条目重放与密文篡改。
- **零明文泄露**：`meta`、Hub 日志与目录流绝不含明文 API Key、认证头或 URL 内嵌凭据；前端不接触加密实现也不接收解密后的明文 API Key。
- **直连模型厂商**：`hub_sync_apply_provider` 在后端解密后直接写入本机服务商库表，API Key 经 `keyring_store` 持久化；后续模型调用由各设备直连模型厂商，Hub 绝不代理转发模型请求流量。
