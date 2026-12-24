import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const script = fileURLToPath(new URL("./cargo-scoped", import.meta.url))

/** 用假 cargo 跑脚本：打印参数、并行数和所在 cgroup，以 7 退出。 */
function run(t, { systemd }) {
  const bin = mkdtempSync(path.join(tmpdir(), "cargo-scoped-"))
  t.after(() => rmSync(bin, { recursive: true, force: true }))
  const cargo = path.join(bin, "cargo")
  writeFileSync(
    cargo,
    '#!/bin/bash\nprintf "%s\\n" "$*" "$CARGO_BUILD_JOBS"\n[ -r /proc/self/cgroup ] && echo "$(</proc/self/cgroup)"\nexit 7\n'
  )
  chmodSync(cargo, 0o755)
  const env = {
    ...process.env,
    PATH: systemd ? `${bin}:${process.env.PATH}` : bin,
  }
  delete env.CARGO_BUILD_JOBS
  delete env.RUSTC_WRAPPER // 不碰本机真实的 sccache 服务
  return spawnSync("/bin/bash", [script, "test", "-p", "a b"], {
    env,
    encoding: "utf8",
  })
}

const hasSystemd =
  spawnSync("systemd-run", [
    "--user",
    "--scope",
    "--quiet",
    "--collect",
    "true",
  ]).status === 0

test("cargo 进独立 scope，参数与退出码原样透传", { skip: !hasSystemd }, (t) => {
  const { status, stdout } = run(t, { systemd: true })
  assert.equal(status, 7)
  assert.match(stdout, /^test -p a b\n2\n/)
  assert.match(stdout, /berth-cargo-\d+\.scope/)
  assert.doesNotMatch(readFileSync("/proc/self/cgroup", "utf8"), /berth-cargo-/)
})

test("没有 systemd-run 时直接跑 cargo", (t) => {
  const { status, stdout } = run(t, { systemd: false })
  assert.equal(status, 7)
  assert.match(stdout, /^test -p a b\n2\n/)
  assert.doesNotMatch(stdout, /berth-cargo-/)
})
