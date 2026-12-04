import { afterEach, describe, expect, it, vi } from "vitest"
import {
  __resetPdfSessionCacheForTests,
  acquirePdfSession,
  pdfSessionKey,
  retirePdfSessions,
} from "./pdf-session-cache"

function createSession() {
  const close = vi.fn().mockResolvedValue(undefined)
  return {
    session: {
      document: {} as never,
      sourceVersion: "v1",
      close,
    },
    close,
  }
}

afterEach(async () => {
  await __resetPdfSessionCacheForTests()
})

describe("pdf session cache", () => {
  it("shares one opening and retains the session after release", async () => {
    const created = createSession()
    const open = vi.fn().mockResolvedValue(created.session)

    const first = acquirePdfSession("pdf-a", async () => open())
    const firstLease = await first.promise
    firstLease.release()

    const secondLease = await acquirePdfSession("pdf-a", async () => open())
      .promise

    expect(open).toHaveBeenCalledTimes(1)
    expect(secondLease.session).toBe(created.session)
    expect(created.close).not.toHaveBeenCalled()
    secondLease.release()
  })

  it("evicts the oldest idle session when the warm limit is exceeded", async () => {
    const created = [
      createSession(),
      createSession(),
      createSession(),
      createSession(),
    ]
    for (const [index, item] of created.entries()) {
      const lease = await acquirePdfSession(
        `pdf-${index}`,
        async () => item.session
      ).promise
      lease.release()
    }

    await Promise.resolve()
    expect(created[0]!.close).toHaveBeenCalledTimes(1)
    for (const item of created.slice(1))
      expect(item.close).not.toHaveBeenCalled()
  })

  it("a retired file opens fresh; the in-use session closes on release", async () => {
    const file = { rootPath: "/w", path: "a.pdf" }
    const idle = createSession()
    const inUse = createSession()
    const fresh = createSession()
    ;(
      await acquirePdfSession(pdfSessionKey(file, 0), async () => idle.session)
        .promise
    ).release()
    const lease = await acquirePdfSession(
      pdfSessionKey(file, 1),
      async () => inUse.session
    ).promise

    retirePdfSessions(file)
    await Promise.resolve()
    expect(idle.close).toHaveBeenCalledTimes(1)
    expect(inUse.close).not.toHaveBeenCalled()

    const reopened = await acquirePdfSession(
      pdfSessionKey(file, 1),
      async () => fresh.session
    ).promise
    expect(reopened.session).toBe(fresh.session)
    reopened.release()

    lease.release()
    await Promise.resolve()
    expect(inUse.close).toHaveBeenCalledTimes(1)
  })
})
