function normalizeCertificateHostname(hostname: string): string {
  const lower = hostname.trim().toLowerCase()
  const unbracketed =
    lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower
  return unbracketed.endsWith(".") ? unbracketed.slice(0, -1) : unbracketed
}

function isValidDnsName(name: string): boolean {
  if (name.length === 0 || name.length > 253) {
    return false
  }
  return name
    .split(".")
    .every(
      (label) =>
        label.length > 0 &&
        label.length <= 63 &&
        /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)
    )
}

/** Canonical dotted-quad IPv4 loopback (127.0.0.0/8), rejecting leading zeros. */
function isCanonicalIpv4Loopback(host: string): boolean {
  const octets = host.split(".")
  if (octets.length !== 4 || octets.some((octet) => !/^\d{1,3}$/.test(octet))) {
    return false
  }
  const values = octets.map(Number)
  return (
    values[0] === 127 &&
    values.every(
      (value, index) =>
        value >= 0 && value <= 255 && octets[index] === String(value)
    )
  )
}

export function isEligibleLocalCertificateHost(hostname: string): boolean {
  const normalized = normalizeCertificateHostname(hostname)
  if (normalized === "::1" || isCanonicalIpv4Loopback(normalized)) {
    return true
  }
  if (!isValidDnsName(normalized)) {
    return false
  }
  return normalized === "localhost" || normalized.endsWith(".localhost")
}

export function toSecureCertificateEndpoint(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== "https:" && parsed.protocol !== "wss:") {
      return null
    }
    const normalizedHostname = normalizeCertificateHostname(parsed.hostname)
    if (!normalizedHostname) {
      return null
    }
    const endpointHost = normalizedHostname.includes(":")
      ? `[${normalizedHostname}]`
      : normalizedHostname
    return `https://${endpointHost}:${parsed.port || "443"}`
  } catch {
    return null
  }
}

/** 能交给系统浏览器或新标签页的地址：只有 http(s)。 */
export function normalizeExternalBrowserUrl(rawUrl: string): string | null {
  try {
    const url = new URL(rawUrl)
    return url.protocol === "http:" || url.protocol === "https:"
      ? url.href
      : null
  } catch {
    return null
  }
}
