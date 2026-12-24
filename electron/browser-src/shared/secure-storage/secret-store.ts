/** 保险库用的加解密：由 `main/host/browser-secret-store.ts` 装入，测试装假的。 */
export type SecretStore = {
  encryptString(plainText: string): Buffer
  decryptString(cipher: Buffer): string
}

/** 不可用时的原因代码，界面负责翻译。 */
export type SecretStoreGap =
  | "not-ready"
  | "encryption-unavailable"
  | "unsealable"

let current: SecretStore | SecretStoreGap = "not-ready"

export function setSecretStore(store: SecretStore | SecretStoreGap): void {
  current = store
}

export function secretStoreGap(): SecretStoreGap | null {
  return typeof current === "string" ? current : null
}

export function getSecretStore(): SecretStore {
  if (typeof current === "string") {
    throw new Error(`secret store: ${current}`)
  }
  return current
}
