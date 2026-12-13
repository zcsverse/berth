# Berth 内置浏览器 CEF 专有编解码器（H.264 / AAC）接入指南

> 适用范围：Berth 桌面端（Tauri 3 + `cef = "=154.5.0"` / `cef-dll-sys 154.5.0+154.0.34`）

## 1. 为什么默认构建下视频站会报“网络有问题”

`src-tauri/Cargo.toml` 默认引用的开源 CEF 分发包处于专利合规原因，编译时默认关闭 `proprietary_codecs`，仅启用开源编解码器（VP8 / VP9 / AV1 / Opus / Vorbis），不包含 **H.264（AVC）** 与 **AAC（MP4A）** 解码器。

国内与海外主流视频站点（B站、YouTube 部分流、文档内嵌 MP4 / HLS 等）在播放器初始化阶段会通过 MSE（`MediaSource.isTypeSupported`）或 `<video>` 管线尝试解码 H.264 + AAC 流；当解码器缺失导致 `MEDIA_ERR_SRC_NOT_SUPPORTED` / `MEDIA_ERR_DECODE` 时，站点前端往往统一降级弹出误导性的“网络有问题，请刷新重试”提示。

## 2. 启用 H.264 / AAC 所需的 CEF 编译参数

编译自定义 CEF 分发包（版本需与 `src-tauri/Cargo.toml` 中锁定的 `cef = "=154.5.0"` 精确匹配，对应 Chromium `154.0.34`）时，在 `GN_DEFINES` 中启用以下参数：

```bash
export GN_DEFINES="is_official_build=true proprietary_codecs=true ffmpeg_branding=Chrome"
```

- `proprietary_codecs=true`：开启 H.264 / AAC 等专有媒体编解码器支持。
- `ffmpeg_branding=Chrome`：链接带完整 Chrome 媒体编解码器集合的 FFmpeg。
- `is_official_build=true`：使用正式构建配置（推荐同时关闭不需要的调试符号以减小分发包体积）。

> 说明：此配置只补齐 H.264 / AAC 解码能力，不包含 Widevine DRM（如 Netflix、Disney+ 等受版权加密保护的视频不在支持范围内）。Berth 现有的防后台外联配置（`src-tauri/src/lib.rs` 中 `cef_runtime()`）保持不变。

## 3. 本地开发通过 `CEF_PATH` 接入

`cef-dll-sys`（`154.5.0+154.0.34`）构建脚本原生支持 `CEF_PATH` 环境变量，并声明了 `cargo::rerun-if-env-changed=CEF_PATH`。

### 步骤

1. 获取或自建开启 `proprietary_codecs=true ffmpeg_branding=Chrome` 的 CEF `154.5.0` 对应平台分发包，解压到本地固定目录（例如 `~/cef/cef_binary_154.5.0_linux64_codecs`）。
2. 确认目录结构满足 `cef-dll-sys` 校验（包含对应平台的 `Release/`、`Resources/`、`include/` 等标准 CEF 分发内容）。
3. 在启动开发环境或构建前导出 `CEF_PATH`：

```bash
# Linux / macOS
export CEF_PATH="$HOME/cef/cef_binary_154.5.0_linux64_codecs"
pnpm tauri dev --features debug-bridge
```

```powershell
# Windows (PowerShell)
$env:CEF_PATH = "C:\cef\cef_binary_154.5.0_windows64_codecs"
pnpm tauri dev --features debug-bridge
```

4. 如需切回默认开源 CEF，只需 `unset CEF_PATH` 后重新编译。

## 4. CI 缓存与发布接入建议

为避免每次发版重复编译 Chromium/CEF（单次完整构建耗时较长且占用高额存储），建议后续在正式发版流水线按以下方式接入：

1. **独立构建与制品托管**：按平台（`linux-x64`、`macos-arm64`、`macos-x64`、`windows-x64`）在专用构建任务中产出 CEF `154.5.0` 专有编解码器压缩包，上传至对象存储或 Release 私有缓存。
2. **固定版本与 SHA256 校验**：在 CI 中下载对应平台压缩包后，强制比对预设的 `SHA256` 校验和，校验通过再解压并设置 `CEF_PATH`。
3. **版本联动**：升级 `src-tauri/Cargo.toml` 中的 `cef` 版本时，同步更新预编译包版本号与 `SHA256` 清单。

## 5. 运行时验证方法

启动接入自定义 `CEF_PATH` 后的 Berth 桌面端，打开任意浏览器 Tab，点击 Tab 栏右侧 **DevTools** 图标打开控制台，执行以下命令检查编解码器支持：

```js
// 1. 检查 H.264 / AAC 原生播放能力（预期均返回 "probably"）
const v = document.createElement("video")
console.log("H.264:", v.canPlayType('video/mp4; codecs="avc1.42E01E"'))
console.log("AAC:", v.canPlayType('audio/mp4; codecs="mp4a.40.2"'))

// 2. 检查 MSE 流式解码支持（预期均返回 true）
console.log("MSE H.264:", MediaSource.isTypeSupported('video/mp4; codecs="avc1.640028"'))
console.log("MSE AAC:", MediaSource.isTypeSupported('audio/mp4; codecs="mp4a.40.2"'))
```

随后访问 B站（`https://www.bilibili.com`）或任意 MP4/HLS 测试视频页，确认画面与音频均能正常起播且不再弹出“网络有问题”报错。
