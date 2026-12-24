import { readFileSync } from "node:fs"
import { join } from "node:path"
import { writeSecureFile } from "../../../shared/secure-storage/secure-file"

export type BrowserProfileSiteStore<Entry> = {
  configure: (profileDirectory: string) => void
  get: (profileId: string, site: string) => Entry | undefined
  /** Null forgets the site. */
  set: (profileId: string, site: string, entry: Entry | null) => void
  list: (profileId: string) => [site: string, entry: Entry][]
}

type StoredSites<Entry> = Record<string, Record<string, Entry>>

export function createBrowserProfileSiteStore<Entry>({
  fileName,
  description,
  parseEntry,
}: {
  fileName: string
  description: string
  parseEntry: (value: unknown, site: string) => Entry | null
}): BrowserProfileSiteStore<Entry> {
  let filePath: string | null = null
  let cached: { path: string; sites: StoredSites<Entry> } | null = null

  const storePath = (): string => {
    if (!filePath) {
      throw new Error(`${fileName} is not configured`)
    }
    return filePath
  }

  const parse = (raw: string): StoredSites<Entry> => {
    const parsed: unknown = JSON.parse(raw)
    const stored: StoredSites<Entry> = {}
    if (!parsed || typeof parsed !== "object" || !("profiles" in parsed)) {
      return stored
    }
    const { profiles } = parsed
    if (!profiles || typeof profiles !== "object") {
      return stored
    }
    for (const [profileId, sites] of Object.entries(profiles)) {
      if (!sites || typeof sites !== "object") {
        continue
      }
      const parsedSites: Record<string, Entry> = {}
      for (const [site, value] of Object.entries(sites)) {
        const entry = parseEntry(value, site)
        if (entry !== null) {
          parsedSites[site] = entry
        }
      }
      stored[profileId] = parsedSites
    }
    return stored
  }

  const load = (): StoredSites<Entry> => {
    let path: string
    try {
      path = storePath()
    } catch {
      return {}
    }
    if (cached?.path === path) {
      return cached.sites
    }
    let sites: StoredSites<Entry> = {}
    try {
      sites = parse(readFileSync(path, "utf-8"))
    } catch {}
    cached = { path, sites }
    return sites
  }

  const persist = (sites: StoredSites<Entry>): void => {
    try {
      const path = storePath()
      cached = { path, sites }
      writeSecureFile(
        path,
        `${JSON.stringify({ version: 1, profiles: sites }, null, 2)}\n`
      )
    } catch (error) {
      // Keep cached site preferences usable when a disk write fails.
      console.error(`[browser] Could not save ${description}:`, error)
    }
  }

  return {
    configure: (profileDirectory) => {
      filePath = join(profileDirectory, fileName)
    },
    get: (profileId, site) => load()[profileId]?.[site],
    set: (profileId, site, entry) => {
      const stored = load()
      const sites = { ...stored[profileId] }
      if (entry === null) {
        delete sites[site]
      } else {
        sites[site] = entry
      }
      persist({ ...stored, [profileId]: sites })
    },
    list: (profileId) =>
      Object.entries(load()[profileId] ?? {}).sort(([a], [b]) =>
        a.localeCompare(b)
      ),
  }
}
