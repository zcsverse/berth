# 同步与发布流程

## 仓库

| remote | 仓库 | 用途 |
|---|---|---|
| `origin` | `zcsverse/berth-private`（私有） | 完整开发历史，日常 push 都到这里 |
| `public` | `zcsverse/berth`（公开） | 只有发布快照；push 地址故意设为 `DISABLED-use-snapshot-publish`，只读 |

代码里的仓库地址（`tauri.conf.json` 更新器、`Cargo.toml`、README、设置页）都指向公开仓库，不要改成私有仓库。

## worktree 与分支

| 目录 | 分支 | `git push` 到 |
|---|---|---|
| `~/Project/berth-dev` | `dev` | `origin/dev` |
| `~/Project/berth` | `main` | `origin/main` |

- 在 `berth-dev` 开发；合并到 main 要去 `berth` 目录做（main 已在那个 worktree 检出，`berth-dev` 里切不过去）。
- 不要在 git 里给 `public` 配可用的 push 地址，也不要 `git push public`。

## 日常流程

代码只在 dev 上改，单向流动：`dev` → `main` → 公开仓库 + 插件仓库。

```bash
# 平时（berth-dev）：开发、提交
git push                        # → origin/dev，私有备份，不对外

# 发版（任意目录）：dev 的工作区要干净（.berth/ 除外）
scripts/release <版本>            # 推 dev → 合并进 main → 改版本号 → 推 main → 版本号带回 dev → 等公开 Test 与安装包构建都绿 → 打 tag → 发插件
scripts/release --no-wait <版本>  # 同上，但不等公开 Test 与构建就打 tag（tag 发布仍会等 main 上的安装包构建完成）
```

`scripts/release` 组合下面的命令，只有不走完整发版时才单独用（例如 dev 有未发布的工作、要从 main 发紧急修复）：

```bash
# 在 berth 目录
git merge dev && git push       # → origin/main（私有，不对外）
scripts/publish-public          # 去掉内部资料后作为一个快照提交推到公开 main → 触发公开 Test
scripts/publish-public --tag    # 同上，再推 v<package.json 版本> tag → 触发 Release 构建全平台安装包
scripts/publish-plugins         # 把 plugins/ 同步到公开插件仓库 zcsverse/berth-plugins（设置页「插件仓库」从这里取），没有变化时什么都不做
```

## 注意

- **私有仓库不跑 CI**：私有仓库的 Actions 已关闭，只存代码；push 到 `origin` 没有任何检查，问题要到 `publish-public` 后才在公开仓库的 Test 暴露。发布前本地先过一遍要改动的 crate 的 clippy 和相关测试（规则见 `docs/verification.md`）。
- **Windows clippy 更严**：公开 Test 在 windows-latest 跑 `cargo clippy`，曾因 Linux 本地没报的 lint 失败；看 `gh run list -R zcsverse/berth` 确认是绿的。
- **什么时候构建安装包**：安装包在推 main（`publish-public`）时就构建，与公开 Test 并行：Release 工作流完整构建、签名、打包，安装包存成 artifact（保留 14 天）。`--tag` 只是把同一提交在 main 上的构建产物挂到 Release（不再编译）；main 构建还在跑时 tag 发布会等它，失败则中止。发布前核对 `latest.json` 平台与 deb/rpm 数量，不齐不发布。
- **重建 main 的安装包**（构建失败、artifact 过期）：`gh workflow run release.yml -R zcsverse/berth --ref main`，成功后重推 tag（或在失败的 tag run 上 `gh run rerun --failed`）。
- **缓存只在 main 上存**：GitHub 缓存按 ref 隔离，tag 读不到别的 tag 存的缓存。
- **先改版本再 `--tag`**：版本取自 `package.json`（`scripts/set-version.mjs`），重复版本会撞已有 tag。
- **失败了用同一版本号重跑**：Test 或 main 构建失败时还没打 tag，在 dev 修好后 `scripts/release <同一版本>` 即可。打 tag 之后（挂产物、校验）失败会留下 draft release，重跑同一版本时脚本会删掉 draft 与 tag 再重打；只有已正式发布的版本才必须换版本号。
- **不公开的内容**：`scripts/publish-public` 的 `EXCLUDE` 决定哪些路径不进公开仓库，新增内部资料目录时加进去；脚本还会拦截本机路径和密钥。
- **首次 CEF 版本的发布说明要点**：发版提交正文（也是 GitHub Release 正文）需注明两件事：① Linux 最低要求提升至 Ubuntu 24.04 / Debian 13（GTK ≥ 4.14）；② 切换 CEF 后浏览器存储源变化，界面布局、Agent 排序、标签页状态、克隆目录等 `localStorage` 会重置一次（数据库与项目文件不受影响）。
- **本地打包用 `cargo tauri build`（不要用 `pnpm tauri build`）**：npm 版 `@tauri-apps/cli@3.0.0-alpha.6` 缺少 CEF 154 的 `libEGL` 修复（tauri#16338），在 Linux 上打包必然失败。安装与 `src-tauri/Cargo.toml` 同一 rev 的 CLI 后再打包（`pnpm release:deb` 已同步切到 `cargo tauri`）：
  ```bash
  rev=$(sed -nE 's/^tauri = \{ git = "[^"]+", rev = "([0-9a-f]+)".*/\1/p' src-tauri/Cargo.toml)
  cargo install tauri-cli --git https://github.com/tauri-apps/tauri --rev "$rev" --locked
  cargo tauri build -b deb
  ```
  待上游发布包含该修复的更高版本 npm CLI 后改回 `pnpm tauri`。
- **签名密钥**：updater 私钥在本机 `~/.tauri/berth.key`，密码在 `~/.tauri/berth.key.password`，公钥写在 `tauri.conf.json`；对应的 `TAURI_SIGNING_PRIVATE_KEY(_PASSWORD)` 只配在公开仓库的 Actions secrets。丢了私钥，已安装的用户就收不到自动更新，要另外备份。macOS 签名见 `macos-signing.md`。
- **设置 secret 不要用对话框的 `!`**：它不是交互终端，`gh secret set` 会存进空值。用文件喂：`gh secret set NAME -R zcsverse/berth < 文件`。
- **归档不删**：暂时不用但不确定能删的文件移到本机的 `REMOVE/` 并 `git rm --cached`；该目录被 `.gitignore` 忽略，不进 git。
- **README 截图**：放在 `docs/screenshots/`（会发布到公开仓库），截图前确认画面里没有私有项目名、会话内容和本机路径。
