import { strict as assert } from "node:assert"
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { setTimeout as sleep } from "node:timers/promises"

import { watchSources } from "./dev-watch.mjs"

function start(t, onChange = () => {}) {
  const root = mkdtempSync(join(tmpdir(), "berth-dev-watch-"))
  mkdirSync(join(root, "a/b"), { recursive: true })
  mkdirSync(join(root, "target"))
  writeFileSync(join(root, "a/b/x.rs"), "0")
  const runs = []
  const close = watchSources(root, {
    match: (file) => file.endsWith(".rs"),
    debounceMs: 60,
    onChange: (files) => {
      runs.push(files.map((file) => file.slice(root.length + 1)).sort())
      return onChange()
    },
  })
  t.after(() => {
    close()
    rmSync(root, { recursive: true, force: true })
  })
  return { root, runs }
}

test("改名替换过的文件，之后再改仍能收到", async (t) => {
  const { root, runs } = start(t)
  for (const text of ["1", "2"]) {
    writeFileSync(join(root, "a/b/tmp"), text)
    renameSync(join(root, "a/b/tmp"), join(root, "a/b/x.rs"))
    await sleep(200)
  }
  writeFileSync(join(root, "a/b/x.rs"), "3")
  await sleep(200)
  assert.deepEqual(runs, [["a/b/x.rs"], ["a/b/x.rs"], ["a/b/x.rs"]])
})

test("新建目录里的文件会触发，无关文件与 target 不触发", async (t) => {
  const { root, runs } = start(t)
  writeFileSync(join(root, "a/b/x.txt"), "1")
  writeFileSync(join(root, "target/x.rs"), "1")
  await sleep(200)
  assert.deepEqual(runs, [])
  mkdirSync(join(root, "a/n/m"), { recursive: true })
  writeFileSync(join(root, "a/n/m/new.rs"), "1")
  await sleep(200)
  assert.deepEqual(runs, [["a/n/m/new.rs"]])
})

test("执行期间的改动不并行，结束后补跑一次", async (t) => {
  let active = 0
  let peak = 0
  const { root, runs } = start(t, async () => {
    peak = Math.max(peak, ++active)
    await sleep(300)
    active--
  })
  writeFileSync(join(root, "a/b/x.rs"), "1")
  await sleep(150)
  writeFileSync(join(root, "a/b/x.rs"), "2")
  await sleep(100)
  writeFileSync(join(root, "a/b/y.rs"), "3")
  await sleep(700)
  assert.equal(peak, 1)
  assert.deepEqual(runs, [["a/b/x.rs"], ["a/b/x.rs", "a/b/y.rs"]])
})
