"use client"

import { useState } from "react"
import { KeyRound } from "lucide-react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import {
  browserPasswordHost,
  browserPasswords,
  type BrowserPasswordSavePrompt,
  type BrowserPasswordSavePromptAction,
} from "@/lib/desktop/browser-passwords"
import { toast } from "@/lib/notify"
import {
  clearBrowserPasswordSavePrompt,
  useBrowserPasswordPage,
} from "./browser-password-page-store"

/**
 * 登录成功后地址栏旁的「保存密码 / 更新密码」。
 * 移植自 Orca（stablyai/orca，MIT）的 BrowserPasswordSaveButton。
 */
export function BrowserPasswordSaveButton({ tabId }: { tabId: string }) {
  const prompt = useBrowserPasswordPage(tabId)?.savePrompt
  return prompt ? (
    <SavePopover key={prompt.promptId} tabId={tabId} prompt={prompt} />
  ) : null
}

function SavePopover({
  tabId,
  prompt,
}: {
  tabId: string
  prompt: BrowserPasswordSavePrompt
}) {
  const t = useTranslations("Browser.passwords")
  const [open, setOpen] = useState(true)
  const [username, setUsername] = useState(prompt.username)
  const isUpdate = prompt.mode === "update"
  const title = isUpdate ? t("updatePassword") : t("savePassword")

  const respond = (action: BrowserPasswordSavePromptAction) => {
    clearBrowserPasswordSavePrompt(tabId)
    void browserPasswords("respondSavePrompt", {
      promptId: prompt.promptId,
      action,
      username,
    })
      .then((ok) => {
        if (!ok && action !== "dismiss") toast.error(t("saveFailed"))
      })
      .catch(() => toast.error(t("saveFailed")))
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button type="button" variant="outline" size="xs" className="shrink-0">
          <KeyRound className="size-3.5" />
          {title}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={6}
        className="w-80 gap-3 rounded-lg p-3"
        // 自己弹出来的：不抢网页里正在打字的焦点
        onOpenAutoFocus={(event) => event.preventDefault()}
      >
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault()
            respond("save")
          }}
        >
          <div className="space-y-1">
            <div className="text-sm font-medium">{title}</div>
            <div className="truncate text-xs text-muted-foreground">
              {browserPasswordHost(prompt.origin)}
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`password-save-${prompt.promptId}`}>
              {t("username")}
            </Label>
            <Input
              id={`password-save-${prompt.promptId}`}
              value={username}
              disabled={isUpdate}
              onChange={(event) => setUsername(event.target.value)}
            />
          </div>
          <div className="flex items-center gap-2">
            {!isUpdate && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => respond("never")}
              >
                {t("never")}
              </Button>
            )}
            <Button
              type="button"
              variant="secondary"
              size="xs"
              className="ml-auto"
              onClick={() => respond("dismiss")}
            >
              {t("notNow")}
            </Button>
            <Button type="submit" size="xs">
              {isUpdate ? t("update") : t("save")}
            </Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  )
}
