// next build 之后逐个解析产物 JS：SWC 压缩偶尔产出非法语法（如模板字符串里的 \00），
// WebKit 会整块拒绝执行、卡在启动页，必须在打包时拦下。
import { execFileSync } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { Script } from "node:vm"

const dir = "out/_next/static"
const bad = []
for (const rel of readdirSync(dir, { recursive: true })) {
  if (!rel.endsWith(".js")) continue
  const src = readFileSync(join(dir, rel), "utf8")
  try {
    new Script(src, { filename: rel })
  } catch (e) {
    // 静态资源（如 media/ 下的第三方 ESM）含 import/export，改用 ESM 语法校验。
    if (
      e instanceof SyntaxError &&
      (e.message.includes("Cannot use import statement outside a module") ||
        e.message.includes("Unexpected token 'export'"))
    ) {
      try {
        execFileSync(process.execPath, ["--check", "--input-type=module"], {
          input: src,
          stdio: "pipe",
        })
        continue
      } catch (esmErr) {
        const stderr =
          esmErr && typeof esmErr === "object" && "stderr" in esmErr
            ? String(esmErr.stderr).trim()
            : String(esmErr)
        bad.push(`${rel}: ${stderr || e.message}`)
        continue
      }
    }
    bad.push(`${rel}: ${e.message}`)
  }
}
if (bad.length) {
  console.error(`产物 JS 语法错误：\n${bad.join("\n")}`)
  process.exit(1)
}
