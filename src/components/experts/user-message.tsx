"use client"

import { Fragment, useEffect, useRef, useState, type ReactNode } from "react"
import { useTranslations } from "next-intl"

import { MarkdownLink } from "@/components/ai-elements/markdown-link"
import { inlineCodePathUrl } from "@/components/ai-elements/remark-inline-code-paths"
import { cn } from "@/lib/utils"

const CODE = "rounded bg-[var(--md-code-bg)] font-mono text-[0.88em]"

// 代码块、行内代码、网址、带目录的路径；只有文件名的（`Node.js`）分不清，要写成行内代码才认
const TOKEN =
  /```[^\n`]*\n([\s\S]*?)\n?```\n?|`([^`\n]+)`|(https?:\/\/[^\s<>"'`，。；、！？（）《》]+)|((?:~|\.{1,2})?\/?(?:[\w@.+-]+\/)+[\w@.+-]+(?:#page=\d+|#L\d+|:\d+)?)/g

/** 用户写的是普通文字：换行、符号原样，只把代码、网址和文件路径挑出来。 */
function renderUserText(text: string): ReactNode[] {
  const nodes: ReactNode[] = []
  let from = 0
  const link = (href: string, label: string) => (
    <MarkdownLink href={href}>{label}</MarkdownLink>
  )
  for (const match of text.matchAll(TOKEN)) {
    const [whole, block, code, rawUrl, path] = match
    let end = match.index + whole.length
    let node: ReactNode
    if (block !== undefined)
      node = (
        <pre className={cn(CODE, "my-1 overflow-x-auto px-2.5 py-1.5")}>
          {block}
        </pre>
      )
    else if (rawUrl) {
      // 句尾的标点不是网址的
      const url = rawUrl.replace(/[.,;:!?)\]]+$/, "")
      end -= rawUrl.length - url.length
      node = link(url, url)
    } else {
      const href = inlineCodePathUrl(code ?? path)
      if (href) node = link(href, code ?? path)
      else if (code) node = <code className={cn(CODE, "px-1")}>{code}</code>
      else continue
    }
    nodes.push(text.slice(from, match.index), node)
    from = end
  }
  nodes.push(text.slice(from))
  return nodes
}

/** 约 8 行；多出不到两行的不值得折叠。 */
const FOLD_PX = 164
const FOLD_SLACK_PX = 40

export function UserMessage({ text }: { text: string }) {
  const t = useTranslations("BerthTasks.threads")
  const contentRef = useRef<HTMLDivElement>(null)
  const [long, setLong] = useState(false)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const content = contentRef.current
    if (!content || typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(() =>
      setLong(content.offsetHeight > FOLD_PX + FOLD_SLACK_PX)
    )
    observer.observe(content)
    return () => observer.disconnect()
  }, [])
  const folded = long && !open
  return (
    <div className="max-w-[85%] rounded-2xl bg-muted px-3.5 py-2 text-sm text-foreground">
      <div
        className={cn(
          folded &&
            "overflow-hidden [mask-image:linear-gradient(black_70%,transparent)]"
        )}
        style={folded ? { maxHeight: FOLD_PX } : undefined}
      >
        <div ref={contentRef} className="wrap-anywhere whitespace-pre-wrap">
          {renderUserText(text).map((node, index) => (
            <Fragment key={index}>{node}</Fragment>
          ))}
        </div>
      </div>
      {long ? (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="mt-1 text-xs text-muted-foreground hover:text-foreground"
        >
          {t(open ? "collapse" : "expand")}
        </button>
      ) : null}
    </div>
  )
}
