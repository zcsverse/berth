"use client"

import type { ReactNode } from "react"
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useTranslations } from "next-intl"
import { resolveWorkspaceReference } from "@/lib/api"
import { openUrl } from "@/lib/platform"
import { useAppUiStore } from "@/stores/app-ui-store"
import { isDesktop } from "@/lib/transport"
import { toErrorMessage } from "@/lib/app-error"
import type { LinkSafetyConfig, LinkSafetyModalProps } from "streamdown"
import { toast } from "@/lib/notify"
import { useActiveFolder } from "@/contexts/active-folder-context"
import { useWorkspaceRuntimeActions } from "@/hooks/workspace/use-workspace-runtime"
import {
  isHomeRelativePath,
  isPathUnderRoot,
  joinRootRel,
} from "@/lib/files/file-open-target"
import { isAbsoluteFilePath } from "@/lib/files/file-path-display"
import { deviceOf } from "@/lib/transport/device"
import { cn } from "@/lib/utils"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"

interface LocalFileTarget {
  path: string
  line: number | null
  page: number | null
}

const WINDOWS_ABSOLUTE_PATH = /^[a-zA-Z]:[\\/]/
const URL_SCHEME = /^[a-zA-Z][a-zA-Z\d+\-.]*:/
const ALLOWED_EXTERNAL_PROTOCOLS = new Set([
  "http:",
  "https:",
  "mailto:",
  "tel:",
])
// Protocols handled by the OS (mail client, dialer) rather than a browser
// page load. They must NOT be opened via `window.open(_, "_blank")` — most
// browsers leave behind an empty `about:blank` tab once the OS handler fires.
const OS_HANDLER_PROTOCOLS = new Set(["mailto:", "tel:"])

function normalizeSlashPath(path: string): string {
  return path.replace(/\\/g, "/")
}

/** Strip leading slash before Windows drive letter: /C:/foo → C:/foo */
function stripLeadingSlashOnWindows(p: string): string {
  if (p.startsWith("/") && WINDOWS_ABSOLUTE_PATH.test(p.slice(1))) {
    return p.slice(1)
  }
  return p
}

function decodeUriSafely(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function parseLineValue(raw: string | undefined): number | null {
  if (!raw) return null
  const line = Number.parseInt(raw, 10)
  if (!Number.isFinite(line) || line <= 0) return null
  return line
}

function parseHashLine(hash: string): number | null {
  const normalized = hash.startsWith("#") ? hash.slice(1) : hash
  if (!normalized) return null
  // `L<start>` / `L<start>-<end>` / `L<start>-L<end>` (GitHub-style) — a range
  // (e.g. the editor's "add selection" badge `#L10-25`) jumps to its start line.
  return (
    parseLineValue(normalized.match(/^L(\d+)(?:-L?\d+)?$/i)?.[1]) ??
    parseLineValue(normalized.match(/^line=(\d+)$/i)?.[1]) ??
    parseLineValue(normalized.match(/^(\d+)$/)?.[1])
  )
}

function parseHashPage(hash: string): number | null {
  const normalized = hash.startsWith("#") ? hash.slice(1) : hash
  return parseLineValue(normalized.match(/^page=(\d+)$/i)?.[1])
}

function splitPathAndLine(rawPath: string): LocalFileTarget {
  const trimmed = rawPath.trim()
  const match = trimmed.match(/^(.*):(\d+)(?::\d+)?$/)
  if (!match) {
    return { path: trimmed, line: null, page: null }
  }

  const maybePath = match[1]
  if (!maybePath || maybePath.endsWith("://")) {
    return { path: trimmed, line: null, page: null }
  }

  const line = parseLineValue(match[2])
  if (!line) {
    return { path: trimmed, line: null, page: null }
  }

  return { path: maybePath, line, page: null }
}

function isLocalPathLike(path: string): boolean {
  // "//host/…" (forward slashes) is protocol-relative — a WEB url, not a
  // local path. It must fall through to the external-URL route, never into
  // local file IO. A "\\server\share" (backslashes) IS a local UNC path
  // (a web url never uses backslashes) — the form remark-file-uri-links
  // emits for file://server/share URIs.
  return (
    (path.startsWith("/") && !path.startsWith("//")) ||
    path.startsWith("\\\\") ||
    path.startsWith("./") ||
    path.startsWith("../") ||
    path.startsWith("~/") ||
    WINDOWS_ABSOLUTE_PATH.test(path)
  )
}

function parseLocalFileTarget(rawUrl: string): LocalFileTarget | null {
  const trimmed = rawUrl.trim()
  if (!trimmed) return null

  if (trimmed.toLowerCase().startsWith("file://")) {
    try {
      const parsed = new URL(trimmed)
      const rawPathname = decodeUriSafely(parsed.pathname)
      // A non-empty host is a UNC authority (file://server/share/x) —
      // preserve it as //server/share/x rather than dropping to /share/x.
      const normalizedPathname = parsed.host
        ? `//${parsed.host}${rawPathname}`
        : stripLeadingSlashOnWindows(rawPathname)
      const pathAndLine = splitPathAndLine(normalizedPathname)
      if (!pathAndLine.path) return null
      return {
        path: normalizeSlashPath(pathAndLine.path),
        line: parseHashLine(parsed.hash) ?? pathAndLine.line,
        page: parseHashPage(parsed.hash),
      }
    } catch {
      return null
    }
  }

  if (URL_SCHEME.test(trimmed) && !WINDOWS_ABSOLUTE_PATH.test(trimmed)) {
    return null
  }

  // Split on raw # / ? before decoding so encoded `%23` / `%3F` inside the
  // path don't get promoted to fragment/query separators (which would point
  // the file opener at the wrong file).
  const hashIndex = trimmed.indexOf("#")
  const rawHash = hashIndex >= 0 ? trimmed.slice(hashIndex) : ""
  const beforeHash = hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed
  const queryIndex = beforeHash.indexOf("?")
  const rawPathPart =
    queryIndex >= 0 ? beforeHash.slice(0, queryIndex) : beforeHash
  const decodedPath = decodeUriSafely(rawPathPart)
  const pathAndLine = splitPathAndLine(decodedPath)
  const normalizedPath = stripLeadingSlashOnWindows(pathAndLine.path)
  if (!isLocalPathLike(normalizedPath)) return null

  return {
    path: normalizeSlashPath(normalizedPath),
    line: parseHashLine(rawHash) ?? pathAndLine.line,
    page: parseHashPage(rawHash),
  }
}

function parseExternalUrl(rawUrl: string): URL | null {
  const trimmed = rawUrl.trim()
  if (!trimmed) return null

  if (trimmed.startsWith("//")) {
    // Protocol-relative: pin to https rather than the page protocol — the
    // page origin (`berth-app://app` in Electron, plain http on remote pages)
    // would otherwise yield a non-https URL; the opener only gets concrete
    // http(s) URLs.
    try {
      return new URL(`https:${trimmed}`)
    } catch {
      return null
    }
  }

  if (!URL_SCHEME.test(trimmed) || WINDOWS_ABSOLUTE_PATH.test(trimmed)) {
    return null
  }

  try {
    return new URL(trimmed)
  } catch {
    return null
  }
}

function getAllowedExternalProtocol(rawUrl: string): string | null {
  const parsed = parseExternalUrl(rawUrl)
  if (!parsed) return null
  const protocol = parsed.protocol.toLowerCase()
  return ALLOWED_EXTERNAL_PROTOCOLS.has(protocol) ? protocol : null
}

/**
 * True when the current window has no Berth host to open URLs through
 * (plain web page).
 */
function isWebOpenerEnvironment(): boolean {
  return !isDesktop()
}

function shouldLetStreamdownOpenExternalUrl(rawUrl: string): boolean {
  if (parseLocalFileTarget(rawUrl)) return false
  const protocol = getAllowedExternalProtocol(rawUrl)
  if (!protocol) return false
  // OS-handler protocols always go through our own path so we can dispatch
  // them via a synthetic anchor click — streamdown's `window.open(_, "_blank")`
  // would otherwise leave a blank tab behind.
  if (OS_HANDLER_PROTOCOLS.has(protocol)) return false
  return isWebOpenerEnvironment()
}

/**
 * Trigger an OS-registered protocol handler (mail client, dialer) from a
 * browser without leaving an empty tab. The synthetic anchor has no
 * `target`, so the browser hands the URL to the OS handler and stays on
 * the current page.
 */
function dispatchOsHandlerUrl(url: string): void {
  const anchor = document.createElement("a")
  anchor.href = url
  anchor.rel = "noreferrer noopener"
  document.body.appendChild(anchor)
  try {
    anchor.click()
  } finally {
    anchor.remove()
  }
}

// True when the opener needs no folder context at all: absolute paths and
// `~/` paths are self-locating (openFilePreview expands the home dir and
// routes them by absolute path — inside a registered folder or not).
function isSelfLocatingPath(path: string): boolean {
  return isAbsoluteFilePath(path) || isHomeRelativePath(path)
}

/**
 * Streamdown's link-safety contract renders this component whenever
 * `onLinkCheck` declines a click. We render nothing — instead we hijack
 * the `isOpen` transition to run our open-target action immediately, then
 * call `onClose()` so streamdown's internal `isOpen` flag flips back to
 * `false` and the next click on the same link is accepted.
 *
 * The handler identities are pinned through refs so a parent re-render
 * mid-flight (translator function, workspace context, etc.) cannot tear
 * down the effect and leave streamdown stuck with `isOpen === true`.
 */
function DirectLinkOpen({
  url,
  isOpen,
  onClose,
  onAction,
}: LinkSafetyModalProps & {
  onAction: (url: string) => Promise<void>
}) {
  const lastOpenedUrlRef = useRef<string | null>(null)
  const onActionRef = useRef(onAction)
  const onCloseRef = useRef(onClose)

  // Sync the latest handler identities into refs after each render so the
  // trigger effect below can stay scoped to `[isOpen, url]` and survive
  // mid-flight parent re-renders.
  useEffect(() => {
    onActionRef.current = onAction
    onCloseRef.current = onClose
  })

  useEffect(() => {
    if (!isOpen) {
      lastOpenedUrlRef.current = null
      return
    }
    if (lastOpenedUrlRef.current === url) return
    lastOpenedUrlRef.current = url
    void onActionRef.current(url).finally(() => {
      onCloseRef.current()
    })
  }, [isOpen, url])

  return null
}

/** 文字里的相对路径从哪个目录起算（对话自己的工作目录）；不设就是当前项目。 */
export const LinkRootContext = createContext<string | null>(null)

const parentDir = (path: string) => path.replace(/[\\/]+[^\\/]+[\\/]*$/, "")

/**
 * 对话里写的路径 → 磁盘上真有的文件，一个不剩就是没有；多于一个是同名的分不清。
 *
 * Agent 写路径有三种习惯：从工作目录起、只写文件名或半截、带上项目名（`berth-dev/src/a.ts`）。
 * 先按原样核对（工作目录、当前项目、各项目所在的目录），都没有才在目录里搜半截路径。
 */
async function locateFiles(
  path: string,
  root: string | null,
  folderPath: string | null
): Promise<string[]> {
  const find = async (dir: string, text: string) =>
    (await resolveWorkspaceReference(dir, text))
      .filter((match) => match.kind === "file")
      .map((match) => match.abs_path)

  if (isSelfLocatingPath(path)) {
    // 目录照旧交给打开那一步处理，这里只认「有没有」
    const found = await resolveWorkspaceReference("", path)
    return found.length > 0 ? [path] : []
  }

  const roots = [...new Set([root, folderPath])].filter((dir) => dir != null)
  const projects = useAppWorkspaceStore
    .getState()
    .allFolders.map((folder) => folder.path)
    .filter((dir) => deviceOf(dir) === deviceOf(roots[0]))
  const bases = /^(?!\.\.\/).+\//.test(path)
    ? new Set([...roots, ...projects.map(parentDir).filter(Boolean)])
    : new Set(roots)
  const exact = await Promise.all(
    [...bases].map((dir) => find("", joinRootRel(dir, path)))
  )
  const hit = exact.find((files) => files.length > 0)
  if (hit) return hit

  for (const dir of roots) {
    // 装着别的项目的目录（家目录之类）太大，搜一遍要几十秒
    if (
      dir !== folderPath &&
      projects.some((project) => isPathUnderRoot(project, dir))
    )
      continue
    const files = await find(dir, path)
    if (files.length > 0) return files
  }
  return []
}

/**
 * 点对话 / 改动里的文件路径：先找到真有的文件再打开，找不到就说没有，
 * 不拿拼出来的路径去开一个读不出内容的标签。
 */
export function useOpenLocalPath() {
  const t = useTranslations("Folder.chat.linkSafety")
  const { activeFolder } = useActiveFolder()
  const folderPath = activeFolder?.path ?? null
  const contextRoot = useContext(LinkRootContext)
  const { openFilePreview } = useWorkspaceRuntimeActions()

  return useCallback(
    async (
      rawPath: string,
      options: { line?: number; page?: number; root?: string | null } = {}
    ) => {
      const path = normalizeSlashPath(rawPath.trim()).replace(/^\.\/+/, "")
      if (!path) return
      const root = options.root ?? contextRoot
      if (!isSelfLocatingPath(path) && !root && !folderPath) {
        toast.error(t("errorCannotOpen"), {
          description: t("errorNoWorkspace"),
        })
        return
      }
      try {
        const files = await locateFiles(path, root, folderPath)
        if (files.length === 0) {
          toast.error(t("errorCannotOpen"), {
            description: t("errorNotFound", { path }),
          })
          return
        }
        if (files.length > 1) {
          // 不猜：当前项目里的交给文件树搜索，别的目录文件树看不到，列出来
          if (folderPath && isPathUnderRoot(files[0], folderPath))
            useAppUiStore.getState().focusProjectFileSearch(path)
          else
            toast.error(t("errorAmbiguous"), {
              description: files.slice(0, 5).join("\n"),
            })
          return
        }
        await openFilePreview(files[0], {
          line: options.line,
          page: options.page,
        })
      } catch (error) {
        toast.error(t("errorFailedOpen"), {
          description: toErrorMessage(error),
        })
      }
    },
    [contextRoot, folderPath, openFilePreview, t]
  )
}

/**
 * Hook returning an async opener for a link or local-file uri: `file://` (and
 * bare local paths) open in the workspace file panel; http(s)/mailto/tel route
 * to the browser / OS handler. Used by the Streamdown link-safety modal and by
 * standalone clickable file affordances (e.g. user-message resource badges).
 */
export function useOpenLinkOrFile() {
  const t = useTranslations("Folder.chat.linkSafety")
  const openLocalPath = useOpenLocalPath()

  return useCallback(
    async (url: string) => {
      const localTarget = parseLocalFileTarget(url)
      if (localTarget) {
        await openLocalPath(localTarget.path, {
          line: localTarget.line ?? undefined,
          page: localTarget.page ?? undefined,
        })
        return
      }

      const protocol = getAllowedExternalProtocol(url)
      if (!protocol) {
        toast.error(t("errorFailedLink"), {
          description: t("errorUnsupportedLinkProtocol"),
        })
        return
      }

      // Dispatch the CANONICAL form: a protocol-relative "//host/…" must
      // reach the desktop opener as a concrete https URL — the opener
      // capability only allows http(s), and raw "//…" would resolve
      // against the webview's own scheme.
      const openTarget = url.trim().startsWith("//")
        ? `https:${url.trim()}`
        : url

      try {
        if (OS_HANDLER_PROTOCOLS.has(protocol) && isWebOpenerEnvironment()) {
          dispatchOsHandlerUrl(openTarget)
        } else {
          await openUrl(openTarget)
        }
      } catch (error) {
        toast.error(t("errorFailedLink"), {
          description: toErrorMessage(error),
        })
      }
    },
    [openLocalPath, t]
  )
}

export function useStreamdownLinkSafety(): LinkSafetyConfig {
  const handleOpenTarget = useOpenLinkOrFile()

  const handleLinkCheck = useCallback(
    (url: string) => shouldLetStreamdownOpenExternalUrl(url),
    []
  )

  const renderModal = useCallback(
    (props: LinkSafetyModalProps) => (
      <DirectLinkOpen {...props} onAction={handleOpenTarget} />
    ),
    [handleOpenTarget]
  )

  return useMemo(
    () => ({
      enabled: true,
      onLinkCheck: handleLinkCheck,
      renderModal,
    }),
    [handleLinkCheck, renderModal]
  )
}

/**
 * Clickable file-path label that routes the file into the workspace file panel.
 */
export function FilePathLink({
  filePath,
  line,
  className,
  title,
  children,
}: {
  filePath: string
  line?: number | null
  className?: string
  title?: string
  children: ReactNode
}) {
  const openLocalPath = useOpenLocalPath()
  // `opening` drives the visual busy state. `openingRef` is the synchronous
  // gate that survives rapid double-fires within a single event tick —
  // React batches the `setOpening(true)` commit, so relying purely on the
  // `disabled` attribute would leave a window where two clicks dispatched
  // before commit could both pass the early-return check.
  const [opening, setOpening] = useState(false)
  const openingRef = useRef(false)

  const handleOpen = useCallback(() => {
    if (openingRef.current) return
    openingRef.current = true
    setOpening(true)
    void openLocalPath(filePath, { line: line ?? undefined }).finally(() => {
      openingRef.current = false
      setOpening(false)
    })
  }, [filePath, line, openLocalPath])

  return (
    <span className={cn("block min-w-0", className)}>
      <button
        type="button"
        title={title ?? filePath}
        aria-busy={opening}
        disabled={opening}
        className="max-w-full cursor-pointer truncate text-left align-bottom hover:underline focus-visible:underline focus-visible:outline-none disabled:cursor-wait disabled:opacity-70 disabled:hover:no-underline"
        onClick={(e) => {
          e.stopPropagation()
          handleOpen()
        }}
      >
        {children}
      </button>
    </span>
  )
}
