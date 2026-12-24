import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import { readFileSync, rmSync } from "node:fs"
import { safeStorage } from "electron"
import {
  secretStoreGap,
  setSecretStore,
  type SecretStore,
} from "../../shared/secure-storage/secret-store"
import { writeSecureFile } from "../../shared/secure-storage/secure-file"

const NONCE_BYTES = 12
const TAG_BYTES = 16

export function createAesGcmSecretStore(key: Buffer): SecretStore {
  return {
    encryptString(plainText) {
      const nonce = randomBytes(NONCE_BYTES)
      const cipher = createCipheriv("aes-256-gcm", key, nonce)
      const sealed = Buffer.concat([
        cipher.update(plainText, "utf8"),
        cipher.final(),
      ])
      return Buffer.concat([nonce, sealed, cipher.getAuthTag()])
    },
    decryptString(cipher) {
      const decipher = createDecipheriv(
        "aes-256-gcm",
        key,
        cipher.subarray(0, NONCE_BYTES)
      )
      decipher.setAuthTag(cipher.subarray(-TAG_BYTES))
      return Buffer.concat([
        decipher.update(cipher.subarray(NONCE_BYTES, -TAG_BYTES)),
        decipher.final(),
      ]).toString("utf8")
    },
  }
}

async function hasOsProtection(): Promise<boolean> {
  // 没有钥匙串的 Linux 上 Electron 会用写死的口令加密，等于明文：当作不可用。
  if (
    process.platform === "linux" &&
    ["basic_text", "unknown"].includes(safeStorage.getSelectedStorageBackend())
  ) {
    return false
  }
  return safeStorage.isAsyncEncryptionAvailable()
}

async function loadKey(
  keyFile: string
): Promise<SecretStore | "encryption-unavailable" | "unsealable"> {
  if (!(await hasOsProtection())) {
    return "encryption-unavailable"
  }
  let sealed: Buffer
  try {
    sealed = readFileSync(keyFile)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return "unsealable"
    }
    const key = randomBytes(32)
    writeSecureFile(
      keyFile,
      await safeStorage.encryptStringAsync(key.toString("base64"))
    )
    return createAesGcmSecretStore(key)
  }
  // 解不开时绝不重新生成：那会让已保存的密码永远打不开。
  try {
    const { result, shouldReEncrypt } =
      await safeStorage.decryptStringAsync(sealed)
    const key = Buffer.from(result, "base64")
    if (key.length !== 32) {
      return "unsealable"
    }
    if (shouldReEncrypt) {
      writeSecureFile(keyFile, await safeStorage.encryptStringAsync(result))
    }
    return createAesGcmSecretStore(key)
  } catch {
    return "unsealable"
  }
}

/** 用户确认删掉全部密码后：密钥已解不开的话一并丢掉，下次用到时换一把新的。 */
export function discardUnsealableBrowserSecretKey(keyFile: string): void {
  if (secretStoreGap() === "unsealable") {
    rmSync(keyFile, { force: true })
  }
}

let loading: Promise<void> | null = null

/**
 * 备好加密密钥：随机生成的一把，由系统钥匙串（Electron safeStorage）加密后放在 `keyFile`。
 * 没备好（钥匙串没解锁等）下次再试；已备好直接返回。
 */
export function prepareBrowserSecretStore(keyFile: string): Promise<void> {
  if (secretStoreGap() === null) {
    return Promise.resolve()
  }
  loading ??= loadKey(keyFile)
    .catch(() => "encryption-unavailable" as const)
    .then(setSecretStore)
    .finally(() => {
      loading = null
    })
  return loading
}
