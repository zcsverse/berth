import { describe, expect, it } from "vitest"

import { normalizeAppUpdateError } from "@/lib/updater"

// 样例文本取自 electron-updater 6.x GitHubProvider 与 Chromium net 错误。
const cases: Array<[string, string]> = [
  [
    "Cannot find latest-linux.yml in the latest release artifacts (https://github.com/o/r/releases/download/v1.0.0/latest-linux.yml): HttpError: 404",
    "source_unreachable",
  ],
  [
    "Unable to find latest version on GitHub (https://github.com/o/r/releases/latest), please ensure a production release exists: HttpError: 404",
    "source_unreachable",
  ],
  ["No published versions on GitHub", "source_unreachable"],
  [
    "Unable to find latest version on GitHub (https://github.com/o/r/releases/latest), please ensure a production release exists: Error: net::ERR_NAME_NOT_RESOLVED",
    "network",
  ],
  ["net::ERR_INTERNET_DISCONNECTED", "network"],
  ["net::ERR_CONNECTION_TIMED_OUT", "network"],
  ["sha512 checksum mismatch, expected abc, got def", "download_failed"],
]

describe("normalizeAppUpdateError", () => {
  it.each(cases)("classifies %s", (rawMessage, kind) => {
    expect(normalizeAppUpdateError(new Error(rawMessage))).toEqual({
      kind,
      rawMessage,
    })
  })
})
