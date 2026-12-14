"use strict"

const { execFileSync } = require("node:child_process")
const path = require("node:path")

/**
 * electron-builder afterPack 钩子：
 * 在 macOS 无正式 Apple 签名证书构建时，electron-builder 会保留预编译 Electron 的
 * 原始 ad-hoc 签名（Identifier=Electron），导致 macOS TCC 将其识别为未知应用并丢失权限。
 * 此处在打包 .dmg/.zip 之前以应用 appId（app.berth）重新做 ad-hoc 签名，保证与旧版一致。
 */
exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== "darwin") {
    return
  }
  const hasSigningIdentity =
    process.env.APPLE_SIGNING === "true" || Boolean(process.env.CSC_LINK)
  if (hasSigningIdentity) {
    return
  }

  const appName = `${context.packager.appInfo.productFilename}.app`
  const appPath = path.join(context.appOutDir, appName)
  const appId = context.packager.appInfo.id || "app.berth"

  console.log(
    `[after-pack] re-signing macOS bundle with ad-hoc identifier=${appId}: ${appPath}`
  )
  execFileSync(
    "codesign",
    ["--force", "--deep", "--sign", "-", "--identifier", appId, appPath],
    { stdio: "inherit" }
  )
}
