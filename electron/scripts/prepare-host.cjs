"use strict"

const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")

const ELECTRON_DIR = path.resolve(__dirname, "..")
const REPO_ROOT = path.resolve(ELECTRON_DIR, "..")
const BUILD_RESOURCES_DIR = path.join(ELECTRON_DIR, "build-resources")
const BIN_OUT_DIR = path.join(BUILD_RESOURCES_DIR, "bin")
const WEB_OUT_DIR = path.join(BUILD_RESOURCES_DIR, "web")
const ICONS_OUT_DIR = path.join(BUILD_RESOURCES_DIR, "icons")

/**
 * 校验路径绝不触碰真实 ~/.berth 或 ~/.berth-dev 目录。
 */
function assertNotRealBerthDir(targetPath, label) {
  const resolved = path.resolve(targetPath)
  const home = os.homedir()
  const forbidden = [
    path.resolve(home, ".berth"),
    path.resolve(home, ".berth-dev"),
  ]
  for (const dir of forbidden) {
    if (resolved === dir || resolved.startsWith(`${dir}${path.sep}`)) {
      throw new Error(
        `Refusing to touch real user data directory (${label}): ${resolved}`
      )
    }
  }
}

/**
 * 推导当前宿主机对应的默认 Rust target triple（用于未显式传 --target 时的 binaries 兜底查找）。
 */
function inferHostRustTriple() {
  if (process.platform === "linux" && process.arch === "x64") {
    return "x86_64-unknown-linux-gnu"
  }
  if (process.platform === "linux" && process.arch === "arm64") {
    return "aarch64-unknown-linux-gnu"
  }
  if (process.platform === "darwin" && process.arch === "arm64") {
    return "aarch64-apple-darwin"
  }
  if (process.platform === "darwin" && process.arch === "x64") {
    return "x86_64-apple-darwin"
  }
  if (process.platform === "win32" && process.arch === "x64") {
    return "x86_64-pc-windows-msvc"
  }
  if (process.platform === "win32" && process.arch === "arm64") {
    return "aarch64-pc-windows-msvc"
  }
  return null
}

function isWindowsTarget(target) {
  if (typeof target === "string" && target.trim()) {
    return target.toLowerCase().includes("windows")
  }
  return process.platform === "win32"
}

function getProfileOrder(profile) {
  if (profile === "debug") return ["debug", "release"]
  if (profile === "release") return ["release"]
  return ["release", "debug"]
}

/**
 * 解析 berth-desktop-host 二进制路径：
 * 优先级：BERTH_HOST_BIN > target/<triple>/<profile> > target/<profile>。
 */
function resolveHostBinary(profile, target) {
  const ext = isWindowsTarget(target) ? ".exe" : ""
  if (process.env.BERTH_HOST_BIN) {
    const explicit = path.resolve(process.env.BERTH_HOST_BIN)
    if (!fs.existsSync(explicit)) {
      throw new Error(`BERTH_HOST_BIN does not exist: ${explicit}`)
    }
    return explicit
  }

  const order = getProfileOrder(profile)
  const candidates = []
  for (const dir of order) {
    if (target) {
      candidates.push(
        path.join(
          REPO_ROOT,
          "src-tauri",
          "target",
          target,
          dir,
          `berth-desktop-host${ext}`
        )
      )
    }
    candidates.push(
      path.join(
        REPO_ROOT,
        "src-tauri",
        "target",
        dir,
        `berth-desktop-host${ext}`
      )
    )
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate
    }
  }
  throw new Error(
    `berth-desktop-host binary not found. Checked:\n  - ${candidates.join("\n  - ")}`
  )
}

/**
 * 解析伴随打包的 berth-cli 二进制路径：
 * 优先级：BERTH_CLI_BIN > target[/<triple>]/<profile>/berth > binaries/berth-cli-<triple> > binaries/berth-cli。
 */
function resolveCliBinary(profile, target) {
  const ext = isWindowsTarget(target) ? ".exe" : ""
  if (process.env.BERTH_CLI_BIN) {
    const explicit = path.resolve(process.env.BERTH_CLI_BIN)
    if (!fs.existsSync(explicit)) {
      throw new Error(`BERTH_CLI_BIN does not exist: ${explicit}`)
    }
    return explicit
  }

  const order = getProfileOrder(profile)
  const candidates = []
  for (const dir of order) {
    if (target) {
      candidates.push(
        path.join(REPO_ROOT, "src-tauri", "target", target, dir, `berth${ext}`)
      )
    }
    candidates.push(
      path.join(REPO_ROOT, "src-tauri", "target", dir, `berth${ext}`)
    )
  }

  const effectiveTarget = target || inferHostRustTriple()
  if (effectiveTarget) {
    candidates.push(
      path.join(
        REPO_ROOT,
        "src-tauri",
        "binaries",
        `berth-cli-${effectiveTarget}${ext}`
      )
    )
  }
  candidates.push(
    path.join(REPO_ROOT, "src-tauri", "binaries", `berth-cli${ext}`)
  )

  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate
    }
  }
  throw new Error(
    `berth-cli binary not found. Checked:\n  - ${candidates.join("\n  - ")}`
  )
}

/**
 * 解析前端静态导出目录（默认 <repo>/out，可通过 BERTH_STATIC_DIR 覆盖）。
 */
function resolveWebDistDir() {
  const webDir = process.env.BERTH_STATIC_DIR
    ? path.resolve(process.env.BERTH_STATIC_DIR)
    : path.join(REPO_ROOT, "out")
  const indexHtml = path.join(webDir, "index.html")
  if (!fs.existsSync(webDir) || !fs.existsSync(indexHtml)) {
    throw new Error(
      `Frontend static export not found or incomplete (missing index.html): ${webDir}`
    )
  }
  return webDir
}

function parseArgs(argv) {
  const opts = {
    profile: "auto",
    target: null,
    checkOnly: false,
    json: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--check-only") {
      opts.checkOnly = true
    } else if (arg === "--json") {
      opts.json = true
    } else if (arg === "--profile" && argv[i + 1]) {
      opts.profile = argv[i + 1]
      i += 1
    } else if (arg.startsWith("--profile=")) {
      opts.profile = arg.slice("--profile=".length)
    } else if (arg === "--target" && argv[i + 1]) {
      opts.target = argv[i + 1]
      i += 1
    } else if (arg.startsWith("--target=")) {
      opts.target = arg.slice("--target=".length)
    }
  }
  return opts
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  const hostBinSrc = resolveHostBinary(opts.profile, opts.target)
  const cliBinSrc = resolveCliBinary(opts.profile, opts.target)
  const webDistSrc = resolveWebDistDir()

  assertNotRealBerthDir(hostBinSrc, "hostBinSrc")
  assertNotRealBerthDir(cliBinSrc, "cliBinSrc")
  assertNotRealBerthDir(webDistSrc, "webDistSrc")
  assertNotRealBerthDir(BUILD_RESOURCES_DIR, "BUILD_RESOURCES_DIR")

  const winTarget = isWindowsTarget(opts.target)
  const ext = winTarget ? ".exe" : ""
  const hostBinDest = path.join(BIN_OUT_DIR, `berth-desktop-host${ext}`)
  const cliBinDest = path.join(BIN_OUT_DIR, `berth-cli${ext}`)
  const berthAliasDest = path.join(BIN_OUT_DIR, `berth${ext}`)
  const hostStat = fs.statSync(hostBinSrc)
  const cliStat = fs.statSync(cliBinSrc)

  const summary = {
    mode: opts.checkOnly ? "check-only" : "prepare",
    platform: process.platform,
    arch: process.arch,
    target: opts.target,
    hostBinSrc,
    hostBinSizeBytes: hostStat.size,
    hostBinDest,
    cliBinSrc,
    cliBinSizeBytes: cliStat.size,
    cliBinDest,
    berthAliasDest,
    webDistSrc,
    webDistDest: WEB_OUT_DIR,
    touchedRealBerthDir: false,
  }

  if (!opts.checkOnly) {
    fs.rmSync(BUILD_RESOURCES_DIR, { recursive: true, force: true })
    fs.mkdirSync(BIN_OUT_DIR, { recursive: true })
    fs.mkdirSync(WEB_OUT_DIR, { recursive: true })
    fs.mkdirSync(ICONS_OUT_DIR, { recursive: true })

    fs.copyFileSync(hostBinSrc, hostBinDest)
    fs.copyFileSync(cliBinSrc, cliBinDest)
    if (!winTarget) {
      fs.chmodSync(hostBinDest, 0o755)
      fs.chmodSync(cliBinDest, 0o755)
      // 在打包目录中建立 berth -> berth-cli 相对软链，确保 resolve_cli_command() 可在宿主同级目录找到 berth。
      fs.symlinkSync("berth-cli", berthAliasDest)
    } else {
      fs.copyFileSync(cliBinDest, berthAliasDest)
    }

    fs.cpSync(webDistSrc, WEB_OUT_DIR, {
      recursive: true,
      dereference: true,
    })

    // 复制托盘单色模板图标与窗口图标到 resources/icons/，保证打包态可见而非退化为透明占位图。
    for (const iconName of [
      "tray-icon-template.png",
      "32x32.png",
      "icon.png",
    ]) {
      const srcIcon = path.join(REPO_ROOT, "src-tauri", "icons", iconName)
      if (fs.existsSync(srcIcon)) {
        fs.copyFileSync(srcIcon, path.join(ICONS_OUT_DIR, iconName))
      }
    }
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
  } else {
    console.log(
      `[prepare-host] ${opts.checkOnly ? "Verified" : "Prepared"} packaging resources:`
    )
    console.log(
      `  host: ${hostBinSrc} (${(hostStat.size / 1024 / 1024).toFixed(1)} MB) -> ${hostBinDest}`
    )
    console.log(
      `  cli : ${cliBinSrc} (${(cliStat.size / 1024 / 1024).toFixed(1)} MB) -> ${cliBinDest} (+ berth${ext})`
    )
    console.log(`  web : ${webDistSrc} -> ${WEB_OUT_DIR}`)
  }
}

try {
  main()
} catch (err) {
  console.error(`[prepare-host] FAILED: ${err?.message || err}`)
  process.exit(1)
}
