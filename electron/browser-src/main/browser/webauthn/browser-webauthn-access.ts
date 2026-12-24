const LOCALHOST_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]"])

function isSecureBrowserOrigin(rawOrigin: string | undefined): boolean {
  if (!rawOrigin) {
    return false
  }
  try {
    const origin = new URL(rawOrigin)
    return (
      origin.protocol === "https:" || LOCALHOST_HOSTNAMES.has(origin.hostname)
    )
  } catch {
    return false
  }
}

/** USB security keys check `hid`; pages cannot pick other HID devices without a device chooser. */
export function allowsBrowserWebAuthnPermission(
  permission: string,
  details?: { securityOrigin?: string }
): boolean {
  return permission === "hid" && isSecureBrowserOrigin(details?.securityOrigin)
}
