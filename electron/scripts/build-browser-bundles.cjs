"use strict"

const fs = require("node:fs")
const path = require("node:path")
const esbuild = require("esbuild")

const ELECTRON_DIR = path.resolve(__dirname, "..")
const SOURCE_DIR = path.join(ELECTRON_DIR, "browser-src")
const BANNER = `/* eslint-disable */
// 本文件由 electron/scripts/build-browser-bundles.cjs 从 browser-src/ 生成，请勿手工编辑。`

/** 内置浏览器的 TypeScript 源码 → 主进程模块与网页 preload（沙箱 preload 只能是单文件）。 */
const BUNDLES = [
  {
    entry: "main/index.ts",
    out: "browser-features-bundle.cjs",
    platform: "node",
  },
  {
    entry: "preload/browser-guest.ts",
    out: "browser-guest-preload.cjs",
    platform: "browser",
  },
  {
    // 只在开过无 opener 的弹窗之后才注册，绕开 Electron 的 SharedWorker 崩溃
    entry: "preload/browser-shared-worker-guard.ts",
    out: "browser-shared-worker-guard-preload.cjs",
    platform: "browser",
  },
]

async function buildBundle({ entry, platform }) {
  const result = await esbuild.build({
    entryPoints: [path.join(SOURCE_DIR, entry)],
    absWorkingDir: SOURCE_DIR,
    bundle: true,
    write: false,
    format: "cjs",
    platform,
    target: platform === "node" ? "node24" : "chrome156",
    external: ["electron"],
    charset: "utf8",
    legalComments: "inline",
    banner: { js: BANNER },
  })
  return result.outputFiles[0].text
}

module.exports = { BUNDLES, ELECTRON_DIR, buildBundle }

if (require.main === module) {
  Promise.all(
    BUNDLES.map(async (bundle) => {
      const code = await buildBundle(bundle)
      fs.writeFileSync(path.join(ELECTRON_DIR, bundle.out), code)
      console.log(`[build-browser-bundles] ${bundle.out} ${code.length} B`)
    })
  ).catch((error) => {
    console.error(error)
    process.exit(1)
  })
}
