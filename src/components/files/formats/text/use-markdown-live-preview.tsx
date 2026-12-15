"use client"

import { useEffect, useRef, useState } from "react"
import type { Extension } from "@codemirror/state"
import {
  isUncPath,
  isVirtualPreviewPath,
  joinRootRel,
  splitAbsPath,
} from "@/lib/files/file-open-target"
import { fileViewerKindFromPath } from "@/lib/files/file-viewer-definition"
import {
  embedEditorForPath,
  embedEditors,
  renderPluginEmbed,
} from "@/lib/plugins/plugin-embed"
import { readFileForEdit } from "@/lib/api"
import { loadLocalImageDataUrl } from "@/lib/files/local-image"
import { openUrl } from "@/lib/platform"
import { useOpenLinkOrFile } from "@/components/ai-elements/link-safety"
import {
  inlineCodePathUrl,
  projectPathHref,
} from "@/components/ai-elements/remark-inline-code-paths"

function safeDecodeUri(value: string) {
  try {
    return decodeURI(value)
  } catch {
    return value
  }
}

const isRemote = (url: string) => /^[a-z][a-z0-9+.-]*:|^\/\//i.test(url)

interface MarkdownLivePreviewInput {
  enabled: boolean
  /** 文档绝对路径 */
  path: string | null
  /** 文档所在目录（相对引用的基准） */
  docDir: string | null
  /** "/x" 引用的基准：所属文件夹根，文件夹外的文件取文档目录 */
  previewRoot: string | null
  owningFolder: { folderId: number; rootPath: string; relPath: string } | null
  openFilePreview: (path: string) => unknown
}

/**
 * 文件编辑器的 markdown live preview：按需加载扩展，处理本地链接 / 图片与嵌入。
 * 扩展只建一次，回调经 ref 读最新上下文。
 */
export function useMarkdownLivePreview({
  enabled,
  path,
  docDir,
  previewRoot,
  owningFolder,
  openFilePreview,
}: MarkdownLivePreviewInput): Extension | null {
  // 行内代码路径与会话里同一口径：相对项目解析，只写文件名时在项目里找
  const openLinkOrFile = useOpenLinkOrFile()
  const latest = {
    openLinkOrFile,
    path,
    docDir,
    previewRoot,
    openFilePreview,
    projectRoot: owningFolder?.rootPath ?? null,
  }
  const context = useRef(latest)
  useEffect(() => {
    context.current = latest
  })

  const [extension, setExtension] = useState<Extension | null>(null)
  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    // 本地引用解析口径：相对文档目录，"/x" 相对预览根
    const resolveLocal = (url: string): string | null => {
      const { path, docDir, previewRoot } = context.current
      const target = url.replace(/[#?].*$/, "")
      const base = target.startsWith("/") ? previewRoot : docDir
      // 虚拟只读文档没有真实目录；UNC 文档的相对路径无法安全还原
      if (!target || !base || isUncPath(base) || isVirtualPreviewPath(path))
        return null
      if (target.startsWith(`${base}/`)) return target
      return safeDecodeUri(
        new URL(
          target.startsWith("/") ? `.${target}` : target,
          `file://${base.replace(/\/+$/, "")}/`
        ).pathname
      )
    }
    // 插件编辑器接管的文件（`embed: true`）由插件页面渲染成图片；读不到 → null
    const renderEmbed = async (absPath: string) => {
      const editor = embedEditorForPath(absPath)
      const split = splitAbsPath(absPath)
      if (!editor || !split) return null
      try {
        const { content } = await readFileForEdit(split.rootPath, split.ioPath)
        return await renderPluginEmbed(
          editor,
          absPath,
          content,
          context.current.projectRoot
        )
      } catch {
        return null
      }
    }
    void import("@/lib/editor/markdown-live-preview").then((m) => {
      if (cancelled) return
      setExtension(
        m.markdownLivePreview({
          onLinkClick: (url) => {
            if (/^berth:\/\//i.test(url)) {
              void context.current.openLinkOrFile(url)
              return
            }
            if (isRemote(url)) {
              void openUrl(url.startsWith("//") ? `https:${url}` : url)
              return
            }
            const target = resolveLocal(url)
            if (target) context.current.openFilePreview(target)
          },
          openCodePath: (code) => {
            const url = inlineCodePathUrl(code)
            if (!url) return null
            const href = projectPathHref(url) ?? url
            return () => void context.current.openLinkOrFile(href)
          },
          resolveImage: async (src) => {
            if (/^(https?:|data:|blob:)/i.test(src)) return src
            if (isRemote(src)) return null
            const target = resolveLocal(src)
            if (!target) return null
            return embedEditorForPath(target)
              ? renderEmbed(target)
              : loadLocalImageDataUrl(target)
          },
          // `![[x]]`：图片或插件能渲染的文件；Obsidian 习惯省略画板后缀（按插件后缀补全），
          // 相对文档目录找不到再相对项目根
          wikiEmbed: {
            load: async (target) => {
              const kind = fileViewerKindFromPath(target)
              const names =
                kind === "image" || embedEditorForPath(target)
                  ? [target]
                  : embedEditors().flatMap((editor) =>
                      editor.suffixes.map((suffix) => `${target}${suffix}`)
                    )
              const root = context.current.projectRoot
              for (const name of names) {
                for (const abs of [
                  resolveLocal(name),
                  root ? joinRootRel(root, name) : null,
                ]) {
                  if (!abs) continue
                  if (kind === "image") {
                    const url = await loadLocalImageDataUrl(abs)
                    if (url) return { url }
                    continue
                  }
                  const url = await renderEmbed(abs)
                  if (url) return { url, openPath: abs }
                }
              }
              return null
            },
            open: (path) => {
              void context.current.openFilePreview(path)
            },
          },
          wikiLinks: {},
        })
      )
    })
    return () => {
      cancelled = true
    }
  }, [enabled])

  return enabled ? extension : null
}
