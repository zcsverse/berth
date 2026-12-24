// Share normalization between main certificate handling and renderer overlays so challenge matching agrees.
export function normalizeCertificateError(error: string): string {
  return error
    .trim()
    .replace(/^net::/i, "")
    .toUpperCase()
}
