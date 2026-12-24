"use client"

import { useCallback, useEffect, useState } from "react"
import { KeyRound } from "lucide-react"
import { useTranslations } from "next-intl"
import {
  Command,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command"
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover"
import {
  browserPasswordHost,
  browserPasswords,
  type BrowserPasswordFieldFocusEvent,
  type BrowserPasswordSuggestion,
} from "@/lib/desktop/browser-passwords"
import { toast } from "@/lib/notify"
import { focusBrowserGuest } from "./browser-guest-layer"
import {
  clearBrowserPasswordField,
  isBrowserPasswordFillClickAllowed,
  useBrowserPasswordPage,
} from "./browser-password-page-store"

/**
 * 登录框下的已存账号列表，由 Berth 画在网页上面，网页看不到也点不到。
 * 移植自 Orca（stablyai/orca，MIT）的 BrowserPasswordFillDropdown。
 */
export function BrowserPasswordFillDropdown({
  tabId,
  visible,
}: {
  tabId: string
  visible: boolean
}) {
  const field = useBrowserPasswordPage(tabId)?.focusedField
  useEffect(() => {
    if (!visible && field) clearBrowserPasswordField(tabId)
  }, [field, tabId, visible])
  if (!visible || !field || field.suggestions.length === 0) return null
  return <FillList key={field.fieldToken} tabId={tabId} field={field} />
}

function FillList({
  tabId,
  field,
}: {
  tabId: string
  field: BrowserPasswordFieldFocusEvent
}) {
  const t = useTranslations("Browser.passwords")
  const [selected, setSelected] = useState(field.suggestions[0].entryId)
  // 在网页里按了向下键：键盘交给列表
  const { keyboardSelection, rect, viewportWidth } = field
  const focusPicker = useCallback(
    (node: HTMLInputElement | null) => {
      if (keyboardSelection) node?.focus()
    },
    [keyboardSelection]
  )

  const choose = (suggestion: BrowserPasswordSuggestion) => {
    if (!isBrowserPasswordFillClickAllowed(tabId)) return
    clearBrowserPasswordField(tabId)
    focusBrowserGuest(tabId)
    void browserPasswords("fill", {
      tabId,
      fieldToken: field.fieldToken,
      entryId: suggestion.entryId,
    })
      .then((result) => {
        if (!result.ok) toast.error(t("fillFailed"))
      })
      .catch(() => toast.error(t("fillFailed")))
  }

  const row = (suggestion: BrowserPasswordSuggestion) => (
    <CommandItem
      key={suggestion.entryId}
      value={suggestion.entryId}
      onMouseDown={(event) => {
        event.preventDefault()
        // 按下就算：点主界面会让网页登录框失焦，列表等不到 click 就关了
        if (event.button === 0) choose(suggestion)
      }}
      onSelect={() => choose(suggestion)}
    >
      <KeyRound className="size-3.5 text-muted-foreground" />
      <span className="min-w-0 flex-1">
        <span className="block truncate">
          {suggestion.username || t("noUsername")}
        </span>
        {!suggestion.exactOrigin && (
          <span className="block truncate text-xs text-muted-foreground">
            {browserPasswordHost(suggestion.origin)}
          </span>
        )}
      </span>
    </CommandItem>
  )
  const exact = field.suggestions.filter((item) => item.exactOrigin)
  const sameSite = field.suggestions.filter((item) => !item.exactOrigin)

  // 网页铺满这个面板：网页里的 1 CSS 像素 = 面板宽度的 1/viewportWidth（网页缩放也成立）
  const px = (value: number) => `${(value / viewportWidth) * 100}cqw`

  return (
    <Popover
      open
      onOpenChange={(open) => !open && clearBrowserPasswordField(tabId)}
    >
      <div className="pointer-events-none absolute inset-0 [container-type:size]">
        <PopoverAnchor asChild>
          <div
            className="absolute"
            style={{
              left: px(rect.x),
              top: px(rect.y),
              width: px(rect.width),
              height: px(rect.height),
            }}
          />
        </PopoverAnchor>
      </div>
      <PopoverContent
        align="start"
        className="w-72 rounded-md p-0"
        onEscapeKeyDown={() => focusBrowserGuest(tabId)}
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
      >
        <Command
          label={t("savedLogins")}
          shouldFilter={false}
          value={selected}
          onValueChange={setSelected}
          onKeyDown={(event) => {
            if (event.key !== " ") return
            event.preventDefault()
            const item = field.suggestions.find(
              ({ entryId }) => entryId === selected
            )
            if (item) choose(item)
          }}
        >
          <div className="sr-only">
            <CommandInput ref={focusPicker} readOnly />
          </div>
          <CommandList>
            {exact.length > 0 && (
              <CommandGroup heading={t("savedLogins")}>
                {exact.map(row)}
              </CommandGroup>
            )}
            {sameSite.length > 0 && (
              <CommandGroup heading={t("otherLogins")}>
                {sameSite.map(row)}
              </CommandGroup>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}
