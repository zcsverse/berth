export function resolveBrowserPopupHttpReferrer(
  referrer: Electron.Referrer | undefined,
  suppressReferrer = false
): Electron.Referrer | undefined {
  if (suppressReferrer || !referrer?.url || referrer.policy === "no-referrer") {
    return undefined
  }
  try {
    const parsed = new URL(referrer.url)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return undefined
    }
  } catch {
    return undefined
  }
  return { url: referrer.url, policy: referrer.policy }
}
