"use client"

import { useCallback, useState } from "react"
import { useTranslations } from "next-intl"
import { cloneRepository, openFolderInWorkspace } from "@/lib/api"
import { extractAppCommandError, toErrorMessage } from "@/lib/app-error"
import { toast } from "@/lib/notify"
import { useGitCredential } from "@/contexts/git-credential-context"
import { useDirectoryPicker } from "@/hooks/use-directory-picker"

/** 上次 clone 的目标目录，重启后沿用（键名沿用内置发现时期，记住的目录不丢）。 */
const TARGET_DIR_KEY = "github:clone-target-dir"

function loadTargetDir(): string {
  try {
    return localStorage.getItem(TARGET_DIR_KEY) ?? ""
  } catch {
    return ""
  }
}

/** `https://host/owner/name(.git)` → `name` */
export function repoDirName(url: string): string {
  return (
    url
      .replace(/[?#].*$/, "")
      .replace(/\/+$/, "")
      .replace(/\.git$/, "")
      .split("/")
      .pop() ?? ""
  )
}

/**
 * 把仓库 clone 到「目录/仓库名」并作为项目打开：目录记住上次的，没有或 `pickDirectory` 时先选。
 * 凭据走 Berth 的 Git 账号（失败时按需询问）。插件视图的 `clone` 动作用它。
 */
export function useRepoClone() {
  const t = useTranslations("RepoClone")
  const { withCredentialRetry } = useGitCredential()
  const [targetDir, setTargetDirState] = useState(loadTargetDir)
  const { pick, dialog } = useDirectoryPicker()

  const setTargetDir = useCallback((dir: string) => {
    try {
      localStorage.setItem(TARGET_DIR_KEY, dir)
    } catch {
      // 存不下就只记本次会话。
    }
    setTargetDirState(dir)
  }, [])

  const clone = useCallback(
    async (url: string, options?: { pickDirectory?: boolean }) => {
      const remembered = options?.pickDirectory ? "" : targetDir
      const base = remembered || (await pick())
      if (!base) return
      setTargetDir(base)
      const fullPath = `${base.replace(/\/+$/, "")}/${repoDirName(url)}`
      try {
        await withCredentialRetry(
          (creds) => cloneRepository(url, fullPath, creds),
          { remoteUrl: url }
        )
        await openFolderInWorkspace(fullPath)
        toast.success(t("cloned", { path: fullPath }))
      } catch (err) {
        if (extractAppCommandError(err)?.code === "already_exists") {
          toast.info(t("exists", { path: fullPath }), {
            action: {
              label: t("open"),
              onClick: () => void openFolderInWorkspace(fullPath),
            },
          })
        } else {
          toast.error(t("failed"), { description: toErrorMessage(err) })
        }
      }
    },
    [withCredentialRetry, targetDir, pick, setTargetDir, t]
  )

  return { targetDir, clone, dialog }
}
