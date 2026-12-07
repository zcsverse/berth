// @ts-check
/// <reference path="../../berth-plugin.d.ts" />
// agy `usage.command`：优先复用 5 分钟内的新鲜本地快照；过期或缺失时调用官方
// `agy usage --json` 一次（零反代、不读 OAuth token），并回写快照供下次复用。

const SNAPSHOT = "~/.cache/berth/agy-statusline.json"
const FRESH_MS = 5 * 60 * 1000

async function readSnapshot() {
  try {
    const stat = await berth.fs.stat(SNAPSHOT)
    if (!stat || stat.kind !== "file") return null
    const data = JSON.parse(await berth.fs.readText(SNAPSHOT))
    if (!data || typeof data !== "object") return null
    return { data, mtimeMs: stat.mtimeMs }
  } catch {
    return null
  }
}

export default async function () {
  const existing = await readSnapshot()
  if (
    existing &&
    Date.now() - existing.mtimeMs < FRESH_MS &&
    existing.data.quota
  ) {
    console.log(
      JSON.stringify({
        ...existing.data,
        updatedAt: Math.trunc(existing.mtimeMs),
      })
    )
    return 0
  }

  const bin = (await berth.process.which("agy")) || "~/.local/bin/agy"
  const res = await berth.process.exec(bin, ["usage", "--json"], {
    timeoutMs: 12000,
  })
  if (res.code !== 0 || !res.stdout.trim()) {
    if (existing?.data?.quota) {
      console.log(
        JSON.stringify({
          ...existing.data,
          updatedAt: Math.trunc(existing.mtimeMs),
        })
      )
      return 0
    }
    console.error(res.stderr.trim() || "agy usage failed")
    return 1
  }

  let parsed
  try {
    parsed = JSON.parse(res.stdout)
  } catch {
    console.error("agy usage returned invalid JSON")
    return 1
  }

  /** @type {Record<string, {used_percent: number, reset_time: string | null}>} */
  const quota = {}
  const groups = parsed?.command?.data?.groups
  if (Array.isArray(groups)) {
    for (const group of groups) {
      for (const bucket of Array.isArray(group?.buckets) ? group.buckets : []) {
        if (
          typeof bucket?.id !== "string" ||
          typeof bucket?.remaining_fraction !== "number"
        ) {
          continue
        }
        quota[bucket.id] = {
          used_percent: Math.round((1 - bucket.remaining_fraction) * 1000) / 10,
          reset_time:
            typeof bucket.reset_time === "string" ? bucket.reset_time : null,
        }
      }
    }
  }

  if (!Object.keys(quota).length) {
    console.error("agy usage returned no quota buckets")
    return 1
  }

  const out = {
    plan_tier: existing?.data?.plan_tier ?? null,
    quota,
  }
  try {
    await berth.fs.writeText(SNAPSHOT, JSON.stringify(out))
  } catch {}
  console.log(JSON.stringify({ ...out, updatedAt: Date.now() }))
  return 0
}
