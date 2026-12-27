# Linux Hub：运行、验证与切换边界

[架构决策](decisions/001-personal-mesh.md) 描述目标。以下是当前开发版可验证的行为，不是正式版升级脚本。

## 操作对象

- `berth hub …` 管理服务端注册表。必须与正在运行的 Hub 使用同一 Linux 用户、同一版本及同一 Hub 数据目录。指定目录时把 `--data-dir <Hub 目录>` 放在具体子命令后。
- `berth mesh …` 管理当前设备的成员身份。这里的 `--data-dir` 指**设备目录**，不是 Hub 目录。同机运行两者时也不能混用。
- `berth service install` 现阶段安装的是 `berth serve`，不能代替 `berth hub start`。后者是前台进程；Hub 运行不证明同机执行服务已入网，也不证明桌面已有设备操作权。监控标记仅在本地显示。
- 只有已确认的设备管理端可操作 Mesh 节点。旧 Hub 缺少 `controller` 或暂时无法核实身份时，新桌面不提供 Mesh 操作入口。独立 SSH 不需要该权限。

## 隔离验证

在仓库的 `src-tauri` 中串行执行，避免与开发编译重叠：

```sh
cargo test -p berth-cli --test hub_lifecycle
cargo test -p berth-cli hub::tests
cargo test -p berth-mesh
```

第一项使用新临时目录及本机随机回环端口，启动真实 CLI 进程，检查同目录重复启动、两个同名设备入网、精确授权、异常停止、重启、降权与撤销。第二、三项补充进程锁、并发消费、动态路径和同步验证。这不是公网、系统自启或手机实机测试。

## 管理与诊断

| 操作 | 判断依据 |
|---|---|
| `berth hub status --json` | `process_state` 为 starting / running / stopped / unknown。旧进程没有锁时无法确定，不能据此重启；目录不存在且未初始化时返回错误。在线数只代表近期心跳。 |
| `berth hub devices --json` | 比对设备的完整 NodeId；相同名称可能来自同一台机器上的不同安装。 |
| `berth mesh status --json` | `joined` 仅说明本机存在成员配置，还需检查 `hub_error` 和自己的成员记录。 |
| `berth hub token create` | 新 CLI 默认单次、600 秒，`--ttl` 指定秒数；批量用途须显式 `--reusable`。旧令牌保持原策略，升级后应检查并吊销不再使用的令牌。 |
| `berth hub controller <完整 NodeId>` | 授予管理端身份：能操作其他设备、能改共享配置（`docs/hub-light-sync.md` §4），追加 `--off` 取消。不能代替服务器 CLI 管理权。节点周期同步；撤权须验证已有连接，不只看界面。 |
| `berth hub token revoke <令牌 ID>` | 禁止再次使用该码，不影响已注册设备。移除设备需单独运行 `berth hub revoke <完整 NodeId>`。重新入网回到普通成员。 |

## 现网迁移前

1. 核实实际服务账号、地址、TLS、服务启动参数、二进制和数据目录，备份 Hub 身份、注册表、共享数据库的一致性快照及服务配置。不得在开发环境复用正式凭据，或让两个进程同时使用同一 Hub 身份。
2. 在新目录和独立端口验证新版本。公网控制面必须使用可信 HTTPS 或受保护通道，不在公网 HTTP 上传入网码、凭据或共享数据。中继经反代或端口映射时显式配置 `--relay-url`。
3. 旧 Hub 与新 CLI 不可混写同一目录：旧程序不认识进程锁、单次码及部分授权字段。确认回滚方案后先升级 Hub，再以准确的桌面 NodeId 核实授权，最后更新客户端。不要为排错直接退网重加。
4. 另行确认切换窗口后才操作正式实例。不得将开发实例上的通过结果当作正式环境已经切换。
