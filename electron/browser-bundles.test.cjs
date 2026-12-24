"use strict"

const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const { test } = require("node:test")
const {
  BUNDLES,
  ELECTRON_DIR,
  buildBundle,
} = require("./scripts/build-browser-bundles.cjs")

for (const bundle of BUNDLES) {
  test(`${bundle.out} 与 browser-src/ 一致（改了源码要跑 pnpm build:browser）`, async () => {
    const committed = fs.readFileSync(
      path.join(ELECTRON_DIR, bundle.out),
      "utf8"
    )
    assert.ok(committed === (await buildBundle(bundle)), "需要重新打包")
  })
}
