import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import process from "node:process"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const srcTauri = path.join(root, "src-tauri")
const outDir = path.join(root, "out")
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"))
const version = pkg.version

const argv = process.argv.slice(2)
const skipFrontend = argv.includes("--skip-frontend")
const targetFlagIndex = argv.indexOf("--target")
const targetTriple =
  targetFlagIndex >= 0 && argv[targetFlagIndex + 1]
    ? argv[targetFlagIndex + 1]
    : null

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    env: process.env,
    stdio: "inherit",
    ...options,
  })
  if (result.error) {
    throw result.error
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1)
  }
}

function resolveCargoTargetDir() {
  return path.resolve(srcTauri, process.env.CARGO_TARGET_DIR || "target")
}

// 1. 构建静态前端导出（out/）
if (!skipFrontend) {
  run("pnpm", ["build"])
}

if (!fs.existsSync(path.join(outDir, "index.html"))) {
  throw new Error(
    `Frontend export missing: ${path.join(outDir, "index.html")}. Run without --skip-frontend first.`
  )
}

// 2. 编译内嵌前端的单二进制无头宿主 berth（零 GUI 图形栈依赖）
const cargoArgs = [
  "build",
  "--manifest-path",
  path.join(srcTauri, "Cargo.toml"),
  "-p",
  "berth-cli",
  "--release",
  "--features",
  "embed-frontend",
]
if (targetTriple) {
  cargoArgs.push("--target", targetTriple)
}

run("cargo", cargoArgs, {
  env: {
    ...process.env,
    BERTH_EMBED_FRONTEND_DIR: outDir,
  },
})

// 3. 归档到 outputs/ 目录
const targetDir = resolveCargoTargetDir()
const exeExt = process.platform === "win32" ? ".exe" : ""
const builtPath = targetTriple
  ? path.join(targetDir, targetTriple, "release", `berth${exeExt}`)
  : path.join(targetDir, "release", `berth${exeExt}`)

if (!fs.existsSync(builtPath)) {
  throw new Error(`Built headless binary not found at ${builtPath}`)
}

const label = targetTriple ?? `${process.platform}-${process.arch}`
const outputDir = path.join(root, "outputs")
const destination = path.join(
  outputDir,
  `berth-headless-${version}-${label}${exeExt}`
)
fs.mkdirSync(outputDir, { recursive: true })
fs.copyFileSync(builtPath, destination)
if (process.platform !== "win32") {
  fs.chmodSync(destination, 0o755)
}

const sizeMb = (fs.statSync(destination).size / (1024 * 1024)).toFixed(2)
console.log(`Headless single binary written to ${destination} (${sizeMb} MB)`)
