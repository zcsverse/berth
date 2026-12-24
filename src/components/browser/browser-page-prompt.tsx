"use client"

import { useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  browserPage,
  browserSiteName,
  type BrowserPagePromptRequest,
} from "@/lib/desktop/browser-page"
import { toast } from "@/lib/notify"
import { removeBrowserPagePrompt, useBrowserPages } from "./browser-page-store"

/** 刚弹出的半秒内不认确认：惹出提问的那次点击或回车不能顺带替用户回答。 */
const ANSWER_GUARD_MS = 500

/**
 * 网页向用户提的问题。`tabId` 为 null 时显示独立小窗口提的问题。
 * 提问规则移植自 Orca（stablyai/orca，MIT）的 browser-page-prompts。
 */
export function BrowserPagePrompt({ tabId }: { tabId: string | null }) {
  const prompt = useBrowserPages(({ prompts }) =>
    prompts.find((item) => item.tabId === tabId)
  )
  return prompt ? <PromptDialog key={prompt.requestId} prompt={prompt} /> : null
}

function PromptDialog({ prompt }: { prompt: BrowserPagePromptRequest }) {
  const t = useTranslations("Browser.pagePrompt")
  const contentRef = useRef<HTMLDivElement | null>(null)
  const [shownAt] = useState(() => performance.now())

  /** null 表示这次不答应，不记住。 */
  const respond = (answer: unknown) => {
    if (answer !== null && performance.now() - shownAt < ANSWER_GUARD_MS) return
    removeBrowserPagePrompt(prompt.requestId)
    void browserPage("respondPrompt", { requestId: prompt.requestId, answer })
      .then((result) => {
        if (result === "failed" && prompt.kind === "external-app")
          toast.error(t("openAppFailed", { scheme: prompt.details.scheme }))
      })
      .catch((error) => console.warn("[BrowserPages] answer failed", error))
  }

  return (
    <Dialog open onOpenChange={(open) => !open && respond(null)}>
      <DialogContent
        ref={contentRef}
        tabIndex={-1}
        className="gap-4 sm:max-w-sm"
        showCloseButton={false}
        aria-describedby={undefined}
        onInteractOutside={(event) => event.preventDefault()}
        onOpenAutoFocus={(event) => {
          // 登录框聚焦用户名；其余不预选按钮，免得顺手一个回车就答了
          if (prompt.kind === "http-auth") return
          event.preventDefault()
          contentRef.current?.focus()
        }}
      >
        {prompt.kind === "site-permission" ? (
          <>
            <DialogHeader>
              <DialogTitle className="text-base [overflow-wrap:anywhere]">
                {t("wants", { site: browserSiteName(prompt.details.origin) })}
              </DialogTitle>
            </DialogHeader>
            <ul className="space-y-1 text-sm">
              {prompt.details.permissions.map((permission) => (
                <li key={permission}>{t(`ask.${permission}`)}</li>
              ))}
            </ul>
            <DialogFooter>
              <Button variant="outline" onClick={() => respond("block")}>
                {t("block")}
              </Button>
              <Button onClick={() => respond("allow")}>{t("allow")}</Button>
            </DialogFooter>
          </>
        ) : prompt.kind === "http-auth" ? (
          <HttpAuthForm details={prompt.details} respond={respond} />
        ) : (
          <ExternalAppForm details={prompt.details} respond={respond} />
        )}
      </DialogContent>
    </Dialog>
  )
}

type Details<K extends BrowserPagePromptRequest["kind"]> = Extract<
  BrowserPagePromptRequest,
  { kind: K }
>["details"]

function HttpAuthForm({
  details,
  respond,
}: {
  details: Details<"http-auth">
  respond: (answer: unknown) => void
}) {
  const t = useTranslations("Browser.pagePrompt")
  const [username, setUsername] = useState("")
  const [password, setPassword] = useState("")
  return (
    <form
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault()
        respond({ username, password })
      }}
    >
      <DialogHeader>
        <DialogTitle className="text-base [overflow-wrap:anywhere]">
          {t("signIn", { site: browserSiteName(details.origin) })}
        </DialogTitle>
        {details.origin.startsWith("http:") && (
          <p className="text-xs text-muted-foreground">{t("notPrivate")}</p>
        )}
        {details.retry && (
          <p role="alert" className="text-xs text-destructive">
            {t("wrongPassword")}
          </p>
        )}
      </DialogHeader>
      <div className="space-y-1.5">
        <Label htmlFor="browser-http-auth-username">{t("username")}</Label>
        <Input
          id="browser-http-auth-username"
          value={username}
          autoComplete="off"
          onChange={(event) => setUsername(event.target.value)}
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="browser-http-auth-password">{t("password")}</Label>
        <Input
          id="browser-http-auth-password"
          type="password"
          value={password}
          autoComplete="off"
          onChange={(event) => setPassword(event.target.value)}
        />
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={() => respond(null)}>
          {t("cancel")}
        </Button>
        <Button type="submit">{t("signInAction")}</Button>
      </DialogFooter>
    </form>
  )
}

function ExternalAppForm({
  details: { appName, scheme, origin, rememberSite },
  respond,
}: {
  details: Details<"external-app">
  respond: (answer: unknown) => void
}) {
  const t = useTranslations("Browser.pagePrompt")
  const [always, setAlways] = useState(false)
  const site = origin ?? rememberSite
  return (
    <>
      <DialogHeader>
        <DialogTitle className="text-base">
          {appName ? t("openApp", { app: appName }) : t("openLink", { scheme })}
        </DialogTitle>
        {site && (
          <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {browserSiteName(site)}
          </p>
        )}
      </DialogHeader>
      {rememberSite && (
        <Label className="flex items-center gap-2 text-sm font-normal [overflow-wrap:anywhere]">
          <Checkbox
            checked={always}
            onCheckedChange={(checked) => setAlways(checked === true)}
          />
          {t("alwaysOpen", { site: browserSiteName(rememberSite), scheme })}
        </Label>
      )}
      <DialogFooter>
        <Button variant="outline" onClick={() => respond(null)}>
          {t("cancel")}
        </Button>
        <Button onClick={() => respond(always ? "always" : true)}>
          {t("open")}
        </Button>
      </DialogFooter>
    </>
  )
}
