#!/usr/bin/env node
//
// Prepare Tauri sidecars before `tauri build` / `tauri dev` consume them.
//
// What it does:
//   1. Resolves the target triple — `--target <triple>` arg, or
//      `TAURI_TARGET_TRIPLE` env, or the host's `rustc -vV` host triple.
//   2. Builds the GUI-owned berth-cli (which also embeds the terminal daemon)
//      only when its source/dependency inputs changed.
//   3. Copies each binary to `src-tauri/binaries/<name>-<triple>{.exe}` so
//      Tauri's externalBin bundler picks them up under their bare names.
//
// Why a separate script (not inline in beforeBuildCommand / GitHub Actions):
//   - Cross-compile in release.yml passes `--target <triple>` so we honour
//     the matrix triple rather than rebuilding for the host.
//   - Local `pnpm tauri dev` / `pnpm tauri build` invoke it without args and
//     build berth-cli for the host while locating sibling release artifacts.
//   - `--dev` (tauri dev / dev-trial) builds with the fast `sidecar-dev` cargo
//     profile; release packaging keeps the size-optimised `release` profile.
//   - Skippable: set `BERTH_SKIP_SIDECAR=1` when iterating on the frontend
//     and you don't need the bundled terminal/agent companions.
//
// Intentionally Node-only (no shell): runs identically on macOS, Linux,
// Windows GitHub runners.

import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import process from "node:process"

const SCRIPT_FILE = fileURLToPath(import.meta.url)
const SCRIPT_DIR = dirname(SCRIPT_FILE)
const SRC_TAURI = resolve(SCRIPT_DIR, "..")
const BINARIES_DIR = join(SRC_TAURI, "binaries")
const CACHE_FILE = join(BINARIES_DIR, ".prepare-sidecars-cache.json")
const CACHE_VERSION = 4

// 桌面端内置单二进制 berth-cli（同时承担命令行入口与 --__internal-daemon 终端守护进程）。
export const BINARIES = [
  {
    packageName: "berth-cli",
    binaryName: "berth",
    sidecarName: "berth-cli",
    noDefaultFeatures: false,
  },
]

// Optional runtimes such as berth-mcp are installed independently and are
// resolved by the GUI through BERTH_MCP_BIN, Settings, sibling development
// layouts, or PATH. Only GUI-owned binaries are staged into desktop packages.

function log(msg) {
  console.log(`[prepare-sidecars] ${msg}`)
}

function die(msg) {
  console.error(`[prepare-sidecars][ERROR] ${msg}`)
  process.exit(1)
}

// Tauri bundles `berth-cli-<triple>`. The product command users type is `berth`.
// After staging the host sidecar, expose that same binary under the product name
// so `PATH=<repo>/src-tauri/binaries` and `bin/berth` resolve the current CLI.
export function syncHostCliCommand(
  sidecarPath,
  { isWindows, ext, target, host }
) {
  if (target !== host) return null
  if (!existsSync(sidecarPath)) return null
  const commandPath = join(dirname(sidecarPath), `berth${ext}`)
  mkdirSync(dirname(commandPath), { recursive: true })
  if (isWindows) {
    copyFileSync(sidecarPath, commandPath)
  } else {
    try {
      unlinkSync(commandPath)
    } catch (error) {
      if (error.code !== "ENOENT") throw error
    }
    symlinkSync(basename(sidecarPath), commandPath)
  }
  if (!isWindows) chmodSync(commandPath, 0o755)
  log(`host command staged at ${commandPath}`)
  return commandPath
}

function filesEqual(left, right) {
  if (!existsSync(right)) return false
  if (statSync(left).size !== statSync(right).size) return false
  return readFileSync(left).equals(readFileSync(right))
}

// 先写同目录临时文件再 rename：目标正被执行（如常驻的 `berth attach`）时，
// 原地 copyFile 会 ETXTBSY；rename 只替换目录项，运行中的进程继续用旧 inode。
export function replaceFileSync(source, destination) {
  const temporary = `${destination}.tmp-${process.pid}`
  try {
    copyFileSync(source, temporary)
    renameSync(temporary, destination)
  } catch (error) {
    try {
      unlinkSync(temporary)
    } catch {}
    throw error
  }
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

function isUsableArtifact(path, target) {
  try {
    const info = statSync(path)
    if (!info.isFile() || info.size === 0) return false
    if (!target.includes("windows") && (info.mode & 0o111) === 0) return false
    return true
  } catch {
    return false
  }
}

function parseArgs(argv) {
  const args = { target: null, dev: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--target" && argv[i + 1]) {
      args.target = argv[++i]
    } else if (a.startsWith("--target=")) {
      args.target = a.slice("--target=".length)
    } else if (a === "--dev") {
      args.dev = true
    }
  }
  return args
}

function resolveHostTriple() {
  try {
    const out = execFileSync("rustc", ["-vV"], { encoding: "utf8" })
    const line = out.split(/\r?\n/).find((l) => l.startsWith("host:"))
    if (!line) throw new Error("rustc -vV missing host: line")
    return line.replace(/^host:\s*/, "").trim()
  } catch (e) {
    die(`cannot determine host triple via rustc -vV: ${e.message}`)
  }
}

function loadCargoMetadata() {
  try {
    return JSON.parse(
      execFileSync(
        "cargo",
        ["metadata", "--format-version", "1", "--no-deps"],
        {
          encoding: "utf8",
          cwd: SRC_TAURI,
        }
      )
    )
  } catch (e) {
    die(`cannot read Cargo workspace metadata: ${e.message}`)
  }
}

function loadToolchainFingerprint() {
  try {
    return {
      cargo: execFileSync("cargo", ["-V"], { encoding: "utf8" }).trim(),
      rustc: execFileSync("rustc", ["-vV"], { encoding: "utf8" }).trim(),
      node: process.version,
    }
  } catch (e) {
    die(`cannot determine build toolchain: ${e.message}`)
  }
}

function workspacePackages(metadata) {
  return new Map(metadata.packages.map((pkg) => [pkg.name, pkg]))
}

function packageDependencyClosure(metadata, packageName) {
  const packages = workspacePackages(metadata)
  const visited = new Set()
  const result = []

  function visit(name) {
    if (visited.has(name)) return
    const pkg = packages.get(name)
    if (!pkg) return
    visited.add(name)
    result.push(pkg)
    for (const dependency of pkg.dependencies) {
      if (dependency.path && dependency.kind !== "dev") {
        visit(dependency.name)
      }
    }
  }

  visit(packageName)
  return result
}

export function collectFiles(root) {
  const files = []
  const ignoredDirectories = new Set([".git", "node_modules", "target"])

  function visit(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory() && ignoredDirectories.has(entry.name)) continue
      const path = join(directory, entry.name)
      if (entry.isDirectory()) {
        visit(path)
      } else if (entry.isFile()) {
        files.push(path)
      }
    }
  }

  visit(root)
  return files.sort()
}

function sidecarInputFiles(binary, metadata) {
  const packages = packageDependencyClosure(metadata, binary.packageName)
  const files = new Set([
    SCRIPT_FILE,
    join(SRC_TAURI, "Cargo.toml"),
    join(SRC_TAURI, "Cargo.lock"),
    join(SRC_TAURI, "tauri.conf.json"),
  ])

  for (const pkg of packages) {
    for (const file of collectFiles(dirname(pkg.manifest_path))) {
      files.add(file)
    }
  }

  return [...files].filter(existsSync).sort()
}

function fingerprintInputs({ binary, target, profile, metadata, toolchain }) {
  const packages = packageDependencyClosure(metadata, binary.packageName)
  const packageVersions = packages
    .map((pkg) => `${pkg.name}@${pkg.version}`)
    .sort()
  const descriptor = {
    cacheVersion: CACHE_VERSION,
    packageName: binary.packageName,
    binaryName: binary.binaryName,
    sidecarName: binary.sidecarName,
    target,
    profile,
    noDefaultFeatures: binary.noDefaultFeatures,
    features: binary.features ?? [],
    packageVersions,
    toolchain,
  }
  const hash = createHash("sha256")
  hash.update(JSON.stringify(descriptor))

  for (const file of sidecarInputFiles(binary, metadata)) {
    hash.update(relative(SRC_TAURI, file))
    hash.update("\0")
    hash.update(readFileSync(file))
    hash.update("\0")
  }

  return {
    fingerprint: hash.digest("hex"),
    packageVersion: packages.find((pkg) => pkg.name === binary.packageName)
      ?.version,
  }
}

function cacheKey({ sidecarName, target, profile, noDefaultFeatures }) {
  return JSON.stringify({ sidecarName, target, profile, noDefaultFeatures })
}

export function cacheEntryNeedsBuild(entry, expected) {
  if (!entry) return true
  if (entry.cacheVersion !== CACHE_VERSION) return true
  if (entry.fingerprint !== expected.fingerprint) return true
  if (entry.packageVersion !== expected.packageVersion) return true
  if (entry.destination !== expected.destination) return true
  if (!expected.artifactUsable) return true
  if (!expected.artifactHash || entry.artifactHash !== expected.artifactHash)
    return true
  return false
}

function emptyCache() {
  return { cacheVersion: CACHE_VERSION, entries: {} }
}

function loadCache() {
  if (!existsSync(CACHE_FILE)) return emptyCache()
  try {
    const cache = JSON.parse(readFileSync(CACHE_FILE, "utf8"))
    if (cache.cacheVersion !== CACHE_VERSION || !cache.entries) {
      log("sidecar cache format changed — rebuilding targets")
      return emptyCache()
    }
    return cache
  } catch (e) {
    log(`sidecar cache unreadable — rebuilding targets (${e.message})`)
    return emptyCache()
  }
}

function saveCache(cache) {
  mkdirSync(BINARIES_DIR, { recursive: true })
  const temporary = `${CACHE_FILE}.tmp-${process.pid}`
  writeFileSync(temporary, `${JSON.stringify(cache, null, 2)}\n`)
  renameSync(temporary, CACHE_FILE)
}

function main() {
  if (process.env.BERTH_SKIP_SIDECAR === "1") {
    log("BERTH_SKIP_SIDECAR=1 — skipping sidecar preparation")
    return
  }

  const { target: cliTarget, dev: devBuild } = parseArgs(process.argv.slice(2))
  const hostTriple = resolveHostTriple()
  const target = cliTarget || process.env.TAURI_TARGET_TRIPLE || hostTriple
  const isWindows = target.includes("windows")
  const ext = isWindows ? ".exe" : ""
  // 本地 dev 默认复用 cargo `dev` profile 且不传 `--target`，与 `berth-gui` 共享 target/debug 缓存；
  // 设 `BERTH_SIDECAR_OPT=1` 可切回优化的 `sidecar-dev` profile。
  const shareHostDevCache =
    devBuild && process.env.BERTH_SIDECAR_OPT !== "1" && target === hostTriple
  const profile = devBuild
    ? shareHostDevCache
      ? "dev"
      : "sidecar-dev"
    : "release"
  const profileDir = profile === "dev" ? "debug" : profile
  const metadata = loadCargoMetadata()
  const toolchain = loadToolchainFingerprint()
  const cache = loadCache()
  log(`target triple: ${target} (profile: ${profile})`)

  // cargo build needs to run from src-tauri so it resolves the local manifest
  // and shares the swatinem/rust-cache key with other cargo invocations.
  for (const binary of BINARIES) {
    const input = fingerprintInputs({
      binary,
      target,
      profile,
      metadata,
      toolchain,
    })
    const key = cacheKey({
      sidecarName: binary.sidecarName,
      target,
      profile,
      noDefaultFeatures: binary.noDefaultFeatures,
    })
    const targetDir = resolve(
      SRC_TAURI,
      process.env.CARGO_TARGET_DIR || "target"
    )
    const built = shareHostDevCache
      ? join(targetDir, profileDir, `${binary.binaryName}${ext}`)
      : join(targetDir, target, profileDir, `${binary.binaryName}${ext}`)
    const dest = join(BINARIES_DIR, `${binary.sidecarName}-${target}${ext}`)
    const destination = relative(SRC_TAURI, dest)
    const artifactUsable = isUsableArtifact(dest, target)
    const artifactHash = artifactUsable ? sha256File(dest) : null
    const expected = { ...input, artifactHash, artifactUsable, destination }

    if (!cacheEntryNeedsBuild(cache.entries[key], expected)) {
      log(`cache hit for ${binary.sidecarName} (${target})`)
      if (binary.binaryName === "berth") {
        syncHostCliCommand(dest, {
          isWindows,
          ext,
          target,
          host: resolveHostTriple(),
        })
      }
      continue
    }

    const profileArgs =
      profile === "release"
        ? ["--release"]
        : profile === "dev"
          ? []
          : ["--profile", profile]
    const profileLabel =
      profileArgs.length > 0
        ? profileArgs.join(" ")
        : "dev (shared debug cache)"
    const featureLabel = binary.noDefaultFeatures
      ? `${profileLabel} --no-default-features`
      : profileLabel
    log(
      `building ${binary.sidecarName} from ${binary.packageName}/${binary.binaryName} ` +
        `(${featureLabel})`
    )
    const args = [
      "build",
      ...profileArgs,
      "--package",
      binary.packageName,
      "--bin",
      binary.binaryName,
    ]
    if (binary.noDefaultFeatures) args.push("--no-default-features")
    if (binary.features) args.push("--features", binary.features.join(","))
    if (!shareHostDevCache) args.push("--target", target)
    execFileSync("cargo", args, { stdio: "inherit", cwd: SRC_TAURI })

    if (!isUsableArtifact(built, target)) {
      die(
        `expected a non-empty executable artifact at ${built} after cargo build`
      )
    }

    mkdirSync(BINARIES_DIR, { recursive: true })
    if (filesEqual(built, dest)) {
      log(`sidecar unchanged at ${dest}`)
    } else {
      replaceFileSync(built, dest)
      log(`sidecar staged at ${dest}`)
    }
    if (!isWindows) {
      chmodSync(dest, 0o755)
    }

    cache.entries[key] = {
      cacheVersion: CACHE_VERSION,
      fingerprint: input.fingerprint,
      packageVersion: input.packageVersion,
      artifactHash: sha256File(dest),
      destination: relative(SRC_TAURI, dest),
    }
    saveCache(cache)

    if (binary.binaryName === "berth") {
      syncHostCliCommand(dest, {
        isWindows,
        ext,
        target,
        host: resolveHostTriple(),
      })
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT_FILE) {
  main()
}
