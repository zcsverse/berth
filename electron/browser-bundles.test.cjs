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
const pageSnapshot = require("./scripts/build-page-snapshot.cjs")

for (const bundle of BUNDLES) {
  test(`${bundle.out} 与 browser-src/ 一致（改了源码要跑 pnpm build:browser）`, async () => {
    const committed = fs.readFileSync(
      path.join(ELECTRON_DIR, bundle.out),
      "utf8"
    )
    assert.ok(committed === (await buildBundle(bundle)), "需要重新打包")
  })
}

test("page-snapshot-bundle.cjs 与所装的 playwright-core 一致（升级后要跑 pnpm build:page-snapshot）", () => {
  const { devDependencies } = require("./package.json")
  const { version } = require("playwright-core/package.json")
  assert.equal(devDependencies["playwright-core"], version, "要锁定精确版本")
  const committed = fs.readFileSync(pageSnapshot.OUT_FILE, "utf8")
  assert.ok(committed === pageSnapshot.buildBundle(), "需要重新生成")
})
