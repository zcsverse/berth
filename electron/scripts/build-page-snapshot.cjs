"use strict"

const fs = require("node:fs")
const path = require("node:path")
const vm = require("node:vm")

const OUT_FILE = path.join(__dirname, "..", "page-snapshot-bundle.cjs")

/** 从 playwright-core 的打包文件里取出它注入网页的脚本；找不到或缺方法就报错，不生成坏文件。 */
function buildBundle() {
  const { version } = require("playwright-core/package.json")
  // `lib/` 不在 package.json 的 exports 里，不能直接 require.resolve
  const core = fs.readFileSync(
    path.join(
      path.dirname(require.resolve("playwright-core/package.json")),
      "lib/coreBundle.js"
    ),
    "utf8"
  )
  const literal =
    /"packages\/playwright-core\/src\/generated\/injectedScriptSource\.ts"\(\) \{\s*"use strict";\s*\w+ = ('(?:[^'\\]|\\.)*');/.exec(
      core
    )?.[1]
  if (!literal)
    throw new Error(`playwright-core ${version} has no injectedScriptSource`)
  const source = vm.runInNewContext(literal)

  const sandbox = { module: {} }
  vm.runInNewContext(source, sandbox)
  const { prototype } = sandbox.module.exports.InjectedScript()
  if (typeof prototype.ariaSnapshotJSON !== "function")
    throw new Error(`playwright-core ${version} lost ariaSnapshotJSON`)
  if (!source.includes("this._lastAriaSnapshotForQuery = ariaSnapshot"))
    throw new Error(`playwright-core ${version} no longer keeps the snapshot`)

  return `/* eslint-disable */
"use strict"

// 本文件由 electron/scripts/build-page-snapshot.cjs 从 playwright-core ${version} 取出，请勿手工编辑。
// Copyright (c) Microsoft Corporation. Licensed under the Apache License, Version 2.0.
module.exports = ${JSON.stringify(source)}
`
}

module.exports = { OUT_FILE, buildBundle }

if (require.main === module) {
  const code = buildBundle()
  fs.writeFileSync(OUT_FILE, code)
  console.log(`[build-page-snapshot] ${OUT_FILE} ${code.length} B`)
}
