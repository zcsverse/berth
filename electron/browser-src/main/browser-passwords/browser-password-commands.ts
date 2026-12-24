import { readFile, stat } from "node:fs/promises"
import { existsSync } from "node:fs"
import { join } from "node:path"
import {
  BrowserWindow,
  clipboard,
  dialog,
  type OpenDialogOptions,
} from "electron"
import type {
  BrowserPasswordEntryEditResult,
  BrowserPasswordImportResult,
  BrowserPasswordImportSource,
  BrowserPasswordsCommands,
} from "../../shared/browser/passwords/browser-passwords-types"
import {
  CHROMIUM_BROWSERS,
  browserRootPath,
  discoverChromiumProfiles,
} from "../browser/cookies/sources/browser-cookie-source-profiles"
import {
  LOGIN_DATABASE_FILES,
  readChromiumBrowserPasswords,
} from "./browser-password-chromium-import"
import {
  BROWSER_PASSWORD_CSV_MAX_BYTES,
  parseBrowserPasswordCsv,
} from "./browser-password-csv-import"
import { fillBrowserPassword } from "./browser-password-guest-service"
import { toBrowserPasswordOrigin } from "./browser-password-origin"
import {
  browserPasswordReauthMethod,
  confirmBrowserPasswordOwner,
} from "./browser-password-reauth"
import { respondToBrowserPasswordSavePrompt } from "./browser-password-save-prompts"
import { browserPasswordVault } from "./browser-password-vault-access"
import type { BrowserPasswordStoreResult } from "./browser-password-vault-file"

type Args = Record<string, unknown>
type Handlers = {
  [K in keyof BrowserPasswordsCommands]: (
    args: Args
  ) =>
    | ReturnType<BrowserPasswordsCommands[K]>
    | Promise<ReturnType<BrowserPasswordsCommands[K]>>
}

// Chrome clears a copied password after two minutes.
const CLIPBOARD_CLEAR_MS = 120_000

function text(value: unknown): string {
  return typeof value === "string" ? value : ""
}

/** A site as people type it: a bare host gets https, then only its origin is kept. */
function siteOrigin(site: string): string | null {
  const trimmed = site.trim()
  return toBrowserPasswordOrigin(
    trimmed.includes("://") ? trimmed : `https://${trimmed}`
  )
}

function editFailure(
  result: BrowserPasswordStoreResult<unknown>
): BrowserPasswordEntryEditResult {
  if (result.ok) {
    return { ok: true }
  }
  if (result.reason === "duplicate" || result.reason === "invalid-password") {
    return { ok: false, reason: result.reason }
  }
  return {
    ok: false,
    reason: result.reason === "invalid-origin" ? "invalid-site" : "unavailable",
  }
}

/** 本机其他 Chromium 系浏览器里存着密码的配置。Windows 上解不开（见 browser-cookie-key），不列。 */
async function importSources(): Promise<BrowserPasswordImportSource[]> {
  if (process.platform === "win32") {
    return []
  }
  const sources: BrowserPasswordImportSource[] = []
  for (const browser of CHROMIUM_BROWSERS) {
    const root = await browserRootPath(browser)
    if (!root || !existsSync(root)) {
      continue
    }
    const profiles = discoverChromiumProfiles(root).profiles.filter(
      ({ directory }) =>
        LOGIN_DATABASE_FILES.some((file) =>
          existsSync(join(root, directory, file))
        )
    )
    for (const profile of profiles) {
      sources.push({
        browserFamily: browser.family,
        browserLabel: browser.label,
        profileDirectory: profile.directory,
        profileLabel:
          profiles.length > 1 ? (profile.account ?? profile.name) : null,
      })
    }
  }
  return sources
}

async function importCsv(): Promise<BrowserPasswordImportResult> {
  const vault = browserPasswordVault()
  if (!vault.availability().available) {
    return { ok: false, reason: "unavailable" }
  }
  const parent = BrowserWindow.getFocusedWindow()
  const options: OpenDialogOptions = {
    properties: ["openFile"],
    filters: [{ name: "CSV", extensions: ["csv"] }],
  }
  const picked = parent
    ? await dialog.showOpenDialog(parent, options)
    : await dialog.showOpenDialog(options)
  const filePath = picked.filePaths[0]
  if (picked.canceled || !filePath) {
    return { ok: false, reason: "canceled" }
  }
  try {
    if ((await stat(filePath)).size > BROWSER_PASSWORD_CSV_MAX_BYTES) {
      return { ok: false, reason: "failed", detail: "too-large" }
    }
    const parsed = parseBrowserPasswordCsv(await readFile(filePath, "utf8"))
    if (parsed.error) {
      return { ok: false, reason: "failed", detail: parsed.error }
    }
    const imported = vault.importRows(
      parsed.rows.map(({ url, username, password, note }) => ({
        origin: url,
        username,
        password,
        note,
      }))
    )
    return imported.ok
      ? {
          ok: true,
          summary: {
            ...imported.value,
            invalid: imported.value.invalid + parsed.invalid,
          },
        }
      : { ok: false, reason: "failed" }
  } catch {
    return { ok: false, reason: "failed", detail: "read-failed" }
  }
}

async function importFromBrowser(
  args: Args
): Promise<BrowserPasswordImportResult> {
  const vault = browserPasswordVault()
  const source = CHROMIUM_BROWSERS.find(
    (browser) => browser.family === args.browserFamily
  )
  if (!source || !vault.availability().available) {
    return { ok: false, reason: "unavailable" }
  }
  const read = await readChromiumBrowserPasswords({
    browserFamily: source.family,
    profileDirectory: text(args.profileDirectory),
  })
  if (!read.ok) {
    return { ok: false, reason: "failed", detail: read.reason }
  }
  const imported = vault.importRows(read.rows)
  return imported.ok
    ? {
        ok: true,
        summary: { ...imported.value, undecryptable: read.undecryptable },
      }
    : { ok: false, reason: "failed" }
}

const handlers: Handlers = {
  status: async () => ({
    availability: browserPasswordVault().availability(),
    settings: browserPasswordVault().settings(),
    reauthMethod: await browserPasswordReauthMethod(),
  }),
  list: () => {
    const listed = browserPasswordVault().list()
    return listed.ok ? listed.value : []
  },
  updateSettings: async ({ offerToSave, fillRequiresReauth }) => {
    // 关掉「填充前确认」本身也要先确认，否则等于没有
    if (
      fillRequiresReauth === false &&
      browserPasswordVault().settings().fillRequiresReauth &&
      !(await confirmBrowserPasswordOwner("settings", {
        always: true,
      }))
    ) {
      return false
    }
    return browserPasswordVault().updateSettings({
      ...(typeof offerToSave === "boolean" ? { offerToSave } : {}),
      ...(typeof fillRequiresReauth === "boolean"
        ? { fillRequiresReauth }
        : {}),
    }).ok
  },
  respondSavePrompt: ({ promptId, action, username }) =>
    typeof promptId === "string" &&
    (action === "save" || action === "never" || action === "dismiss") &&
    respondToBrowserPasswordSavePrompt({
      promptId,
      action,
      ...(typeof username === "string" ? { username } : {}),
    }),
  fill: ({ tabId, fieldToken, entryId }) =>
    fillBrowserPassword({
      tabId: text(tabId),
      fieldToken: text(fieldToken),
      entryId: text(entryId),
    }),
  entryDetails: async ({ entryId }) => {
    if (!(await confirmBrowserPasswordOwner("show"))) {
      return { ok: false, reason: "auth-failed" }
    }
    const password = browserPasswordVault().getPassword(text(entryId))
    const note = browserPasswordVault().getNote(text(entryId))
    if (!password.ok) {
      return {
        ok: false,
        reason: password.reason === "not-found" ? "not-found" : "unavailable",
      }
    }
    return note.ok
      ? { ok: true, password: password.value, note: note.value }
      : { ok: false, reason: "unavailable" }
  },
  copyPassword: async ({ entryId }) => {
    if (!(await confirmBrowserPasswordOwner("copy"))) {
      return { ok: false, reason: "auth-failed" }
    }
    const password = browserPasswordVault().getPassword(text(entryId))
    if (!password.ok) {
      return {
        ok: false,
        reason: password.reason === "not-found" ? "not-found" : "unavailable",
      }
    }
    const copied = password.value
    await clipboard.writeText(copied)
    setTimeout(() => {
      // Why compare first: never wipe something the user copied afterwards.
      void clipboard.readText().then((current) => {
        if (current === copied) {
          void clipboard.clear()
        }
      })
    }, CLIPBOARD_CLEAR_MS).unref()
    return { ok: true }
  },
  addEntry: (args) => {
    const vault = browserPasswordVault()
    const origin = siteOrigin(text(args.site))
    const username = text(args.username).trim()
    if (!origin) {
      return { ok: false, reason: "invalid-site" }
    }
    const matches = vault.findForOrigin(origin)
    if (
      matches.ok &&
      matches.value.exact.some((entry) => entry.username === username)
    ) {
      return { ok: false, reason: "duplicate" }
    }
    const added = vault.add({ origin, username, password: text(args.password) })
    const note = text(args.note)
    return editFailure(
      added.ok && note ? vault.updateNote(added.value.entry.id, note) : added
    )
  },
  updateEntry: (args) => {
    const vault = browserPasswordVault()
    const entryId = text(args.entryId)
    const steps = [
      () => vault.updateUsername(entryId, text(args.username).trim()),
      () => vault.updatePassword(entryId, text(args.password)),
      () => vault.updateNote(entryId, text(args.note)),
    ]
    for (const step of steps) {
      const result = step()
      if (!result.ok) {
        return editFailure(result)
      }
    }
    return { ok: true }
  },
  deleteEntry: ({ entryId }) => browserPasswordVault().remove(text(entryId)).ok,
  deleteAll: async () => {
    if (
      !(await confirmBrowserPasswordOwner("delete-all", {
        always: true,
      }))
    ) {
      return { ok: false, reason: "auth-failed" }
    }
    return browserPasswordVault().deleteAll().ok
      ? { ok: true }
      : { ok: false, reason: "unavailable" }
  },
  listNever: () => {
    const listed = browserPasswordVault().listNever()
    return listed.ok ? listed.value : []
  },
  removeNever: ({ origin }) =>
    browserPasswordVault().removeNever(text(origin)).ok,
  importSources: () => importSources(),
  importCsv: () => importCsv(),
  importFromBrowser,
}

export async function runBrowserPasswordsCommand(
  command: string,
  args: unknown
): Promise<unknown> {
  if (!Object.hasOwn(handlers, command)) {
    throw new Error(`Unknown browser passwords command: ${command}`)
  }
  const safeArgs =
    typeof args === "object" && args !== null && !Array.isArray(args)
      ? args
      : {}
  return handlers[command as keyof Handlers](safeArgs as Args)
}
