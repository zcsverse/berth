# Berth Hub 轻量同步与按需读取

## 1. 三层低带宽同步原理

1. **目录与状态走增量流（零正文传输）**
   - Hub 在 `<data_dir>/hub_sync.db`（SQLite WAL，`0600` 权限）中以 `(kind, id)` 维护统一权威记录，同事务递增单条 `revision` 与全局 `seq`。
   - 新接入或重连时携带 `last_seq` 调用 `GET /hub/sync/changes` 仅拉取 `seq > last_seq` 的轻量头（`SyncItemHeader`，SQL 查询不读取 `body` 列）。
   - 在线时通过 `GET /hub/sync/events`（SSE）接收实时变更头并使对应本地旧正文缓存失效，无轮询、无全量拉取。
2. **正文按需读取 + 304 零重复传输**
   - 仅当用户点开某条记录时才调用 `GET /hub/sync/items/{kind}/{id}?if_none_match_rev=<rev>`。
   - 版本一致时 Hub 直接返回 `304 Not Modified`（0 字节响应体，连磁盘 `body` 列都不读），客户端直接复用本地有界 LRU 缓存（默认上限 `200` 条且总占用 `<= 50 MiB`）。
3. **在线直写 + 离线只读（无离线冲突合并）**
   - 写入与软删除必须携带 `base_rev`（新建为 `0`），版本不一致返回 `409 Conflict { current_rev, current_meta, deleted }`，绝不静默覆盖。
   - 断网自动切换 `online = false, readonly = true`：可继续浏览已持久化的轻量目录（`<data_dir>/hub_sync_catalog.json`）与近期缓存正文，写操作明确返回 `offline_readonly`；重连后按 `last_seq` 自动追平。
   - 未配置 Hub 的单机实例静默保持 `configured = false`，不渲染共享入口，不影响任何本地功能；连上 Hub 后，任务与知识侧栏通过顶栏来源切换（本机 / Hub 共享）同时保留本地入口，本机项目仅对用户显式勾选“共享到 Hub”的目录进行幂等对齐（未勾选与历史目录绝不自动上传，取消共享仅远端软删除且不动本地目录）。
   - **同网设备信任边界（V1）**：个人多设备场景下同网已授权设备默认互信，任意已入网设备均可改删 Hub 共享资源；独立 CLI 进程调用 `berth hub revoke` 撤销设备后，Hub 在 5 秒内（及任何新事件推送前）主动断开旧 SSE 并拒绝后续读写，客户端立即清空失效目录与缓存。

---

## 2. 接口与核心命令

### Hub HTTP / SSE 接口（均需 `Authorization: Bearer <device_credential>`）
- `GET /hub/sync/changes?since_seq=<u64>&kind=<optional>&limit=<optional>`：增量拉取轻量目录（不含 `body`）。
- `GET /hub/sync/items/<kind>/<id>?if_none_match_rev=<optional>`：按需读取完整条目或返回 `304 Not Modified`。
- `PUT /hub/sync/items/<kind>/<id>`：乐观锁新建或更新，`updated_by` 强制绑定认证设备 `node_id`。
- `DELETE /hub/sync/items/<kind>/<id>?base_rev=<u64>`：乐观锁软删除墓碑。
- `GET /hub/sync/events`：SSE 实时轻量变更推送流（`event: change` / `event: lagged`）。

### `berth-core` 核心命令与前端 `src/lib/transport/hub-sync.ts`
- `hub_sync_status` → `hubSyncStatus()`：查询连接态、只读态、`lastSeq` 与 LRU 缓存统计。
- `hub_sync_list` → `hubSyncList(kind?)`：列出本地轻量目录（离线可用）。
- `hub_sync_get_item` → `hubSyncGetItem(kind, id)`：按需读取正文（自动走 304 与离线缓存回退）。
- `hub_sync_put_item` → `hubSyncPutItem(...)`：乐观锁直写，透传 `conflict`。
- `hub_sync_delete_item` → `hubSyncDeleteItem(...)`：乐观锁软删除，透传 `conflict`。
- `hub_sync_refresh` → `hubSyncRefresh()`：手动重读入网凭据并触发一次增量追平。
- 领域扩展命令：`hub_sync_list_shared_folders`、`hub_sync_set_folder_shared`、`hub_sync_publish_provider`、`hub_sync_apply_provider`、`hub_sync_delete_provider`、`hub_sync_import_local_assets`。
- 事件通道：`hub-sync://change`、`hub-sync://catalog-synced`、`hub-sync://status`。

---

## 3. 四类公共资源 Schema

| `kind` | 稳定 `id` | `meta`（随目录流推送，不含正文） | `body`（按需读取） |
|---|---|---|---|
| `device_project` | `<node_id>:<sha256(canonical_path)[..16B]>` | `name`, `nodeId`, `deviceName`, `gitRemote?`（脱敏）, `updatedAt` | `path`, `folderId?`, `projectId?`, `branch?`（仅对显式勾选共享的本机目录由 `reconcile_local_device_projects` 幂等对齐，未变化 0 请求；源码与文件树不进 Hub，点击经既有隧道直达原节点） |
| `task` | `task_<uuid>` | `title`, `stage`, `summary?`, `projectIds[]`, `updatedAt` | `markdown`, `acceptance?` |
| `knowledge` | `note_<uuid>` | `title`, `folder?`, `tags[]`, `excerpt?`（`<= 200` 字符）, `updatedAt` | `markdown`（仅同步显式共享笔记，不动仓库本地 Markdown） |
| `provider` | `provider_<id>` | `name`, `providerType`, `baseUrl?`（脱敏）, `models[]`, `enabled`, `updatedAt` | AEAD 加密信封 `{ v, alg, kdf, salt, nonce, ciphertext }` |

---

## 4. `provider` 端到端加密与零中转安全边界

- **加密机制**：使用信任设备间共享口令经 `Argon2id`（每条独立随机 16B `salt`）派生 32 字节密钥，采用 `AES-256-GCM`（每条独立随机 12B `nonce`）加密敏感载荷，并以 `berth:hub-sync:provider:<shared_id>` 作为 AAD 绑定防止跨条目重放与密文篡改。
- **零明文泄露**：`meta`、Hub 日志与目录流绝不含明文 API Key、认证头或 URL 内嵌凭据；前端不接触加密实现也不接收解密后的明文 API Key。
- **直连模型厂商**：`hub_sync_apply_provider` 在后端解密后直接写入本机服务商库表，API Key 经 `keyring_store` 持久化；后续模型调用由各设备直连模型厂商，Hub 绝不代理转发模型请求流量。
