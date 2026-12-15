// PDF 原件：下载到本机资料目录「来源/」，只留在这台设备（ADR-003），来源文章里放原件链接。
// deps：`http`（判断类型）、`fs`、`process`（curl 下载；http@1 只返回文本，二进制会损坏）。

/** 资料目录里放来源原件的子目录。 */
export const FOLDER = "来源"

const PDF_MAGIC_BASE64 = "JVBERi0" // "%PDF-"
/** `fs.readBase64` 的上限；更大的文件只看响应类型。 */
const MAGIC_CHECK_LIMIT = 16 * 1024 * 1024

/** 主机名与路径（插件运行环境没有 `URL`）。 */
function parts(url) {
  const match = String(url).match(
    /^https?:\/\/(?:[^@/?#]*@)?([^/?#:]+)[^/?#]*([^?#]*)/i
  )
  return {
    hostname: (match?.[1] ?? "").toLowerCase(),
    pathname: match?.[2] || "/",
  }
}

function decode(segment) {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

/** 网址指向 PDF：路径以 .pdf 结尾、arXiv 的 /pdf/，或 HEAD 响应类型是 application/pdf。 */
export async function isPdf(deps, url) {
  const { hostname, pathname } = parts(url)
  if (/\.pdf$/i.test(pathname)) return true
  if (/(^|\.)arxiv\.org$/i.test(hostname) && pathname.startsWith("/pdf/"))
    return true
  try {
    const head = await deps.http.fetch(url, {
      method: "HEAD",
      timeoutMs: 10000,
    })
    return /application\/pdf/i.test(contentType(head.headers))
  } catch {
    return false
  }
}

function contentType(headers) {
  const key = Object.keys(headers ?? {}).find(
    (name) => name.toLowerCase() === "content-type"
  )
  return key ? String(headers[key]) : ""
}

/** 文件名：优先标题，没有就用网址最后一段；去掉路径与系统保留字符。 */
export function fileName(title, url) {
  const fallback = decode(
    parts(url).pathname.split("/").filter(Boolean).pop() ?? ""
  )
  const base = (String(title ?? "").trim() || fallback || "source")
    .replace(/\.pdf$/i, "")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120)
    .replace(/[. ]+$/, "")
  return `${base || "source"}.pdf`
}

/** 目录里不重名的路径：重名加「 (2)」「 (3)」…，不覆盖已有文件。 */
export async function freePath(fs, dir, name) {
  const stem = name.replace(/\.pdf$/i, "")
  for (let index = 1; ; index++) {
    const path = `${dir}/${index === 1 ? name : `${stem} (${index}).pdf`}`
    if (!(await fs.stat(path))) return path
  }
}

/**
 * 下载到 `dir/name`（重名另起），先写 `.part` 再改名，失败不留残件。
 * 返回 `{ ok: true, path }` 或 `{ ok: false, error }`。
 */
export async function download(deps, url, dir, name) {
  await deps.fs.mkdir(dir)
  const path = await freePath(deps.fs, dir, name)
  const part = `${path}.part`
  const run = await deps.process.exec(
    "curl",
    ["-fsSL", "--max-time", "300", "-o", part, "-w", "%{content_type}", url],
    { timeoutMs: 320000 }
  )
  const fail = async (error) => {
    await deps.fs.remove(part)
    return { ok: false, error }
  }
  if (run.code !== 0)
    return fail(`下载失败：${(run.stderr || `curl 退出码 ${run.code}`).trim()}`)
  const stat = await deps.fs.stat(part)
  if (!stat?.size) return fail("下载到的文件是空的")
  // ponytail: 超过 16 MiB 只认响应类型，不读文件头；要严格校验时给 fs 加按字节读开头。
  const isPdfFile =
    stat.size <= MAGIC_CHECK_LIMIT
      ? (await deps.fs.readBase64(part)).startsWith(PDF_MAGIC_BASE64)
      : /application\/pdf/i.test(run.stdout)
  if (!isPdfFile) return fail("下载到的不是 PDF")
  await deps.fs.rename(part, path)
  return { ok: true, path }
}
