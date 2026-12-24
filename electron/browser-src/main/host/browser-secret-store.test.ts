// @vitest-environment node
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import {
  getSecretStore,
  secretStoreGap,
  setSecretStore,
} from "../../shared/secure-storage/secret-store"
import {
  discardUnsealableBrowserSecretKey,
  prepareBrowserSecretStore,
} from "./browser-secret-store"

const keychain = vi.hoisted(() => ({ backend: "gnome_libsecret", id: "a" }))

vi.mock("electron", () => ({
  safeStorage: {
    getSelectedStorageBackend: () => keychain.backend,
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (text: string) =>
      Buffer.from(`${keychain.id}:${text}`),
    decryptStringAsync: async (sealed: Buffer) => {
      const [id, result] = sealed.toString().split(":")
      if (id !== keychain.id) throw new Error("wrong keychain")
      return { result, shouldReEncrypt: false }
    },
  },
}))

let dir: string
let keyFile: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "berth-browser-key-test-"))
  keyFile = join(dir, "browser-passwords.key")
  keychain.backend = "gnome_libsecret"
  keychain.id = "a"
  setSecretStore("not-ready")
})

afterEach(() => {
  setSecretStore("not-ready")
  rmSync(dir, { recursive: true, force: true })
})

it("重启后用同一把密钥解开之前的数据", async () => {
  await prepareBrowserSecretStore(keyFile)
  const sealed = getSecretStore().encryptString("hunter2")
  setSecretStore("not-ready")
  await prepareBrowserSecretStore(keyFile)
  expect(getSecretStore().decryptString(sealed)).toBe("hunter2")
})

it.runIf(process.platform === "linux")(
  "没有真正的系统钥匙串时整体不可用，不落任何文件",
  async () => {
    keychain.backend = "basic_text"
    await prepareBrowserSecretStore(keyFile)
    expect(secretStoreGap()).toBe("encryption-unavailable")
    expect(existsSync(keyFile)).toBe(false)
  }
)

it("密钥解不开时不重新生成；用户删掉全部密码后才换新的", async () => {
  await prepareBrowserSecretStore(keyFile)
  const before = readFileSync(keyFile)
  // 正常时删除全部密码不动密钥
  discardUnsealableBrowserSecretKey(keyFile)
  expect(readFileSync(keyFile)).toEqual(before)

  keychain.id = "b"
  setSecretStore("not-ready")
  await prepareBrowserSecretStore(keyFile)
  expect(secretStoreGap()).toBe("unsealable")
  expect(readFileSync(keyFile)).toEqual(before)

  discardUnsealableBrowserSecretKey(keyFile)
  await prepareBrowserSecretStore(keyFile)
  expect(secretStoreGap()).toBeNull()
})

it("密钥文件被写坏时同样不覆盖", async () => {
  writeFileSync(keyFile, "a:c2hvcnQ=")
  await prepareBrowserSecretStore(keyFile)
  expect(secretStoreGap()).toBe("unsealable")
  expect(readFileSync(keyFile, "utf8")).toBe("a:c2hvcnQ=")
})
