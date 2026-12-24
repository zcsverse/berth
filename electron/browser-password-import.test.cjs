"use strict"

const assert = require("node:assert/strict")
const { createCipheriv, pbkdf2Sync } = require("node:crypto")
const { mkdirSync, mkdtempSync, rmSync } = require("node:fs")
const { tmpdir } = require("node:os")
const { join } = require("node:path")
const { DatabaseSync } = require("node:sqlite")
const { test } = require("node:test")
const { buildBundle } = require("./scripts/build-browser-bundles.cjs")

// vite 5 不认识 node:sqlite，所以这条不放进 vitest，现打包现测
async function loadImporter() {
  const code = await buildBundle({
    entry: "main/browser-passwords/browser-password-chromium-import.ts",
    platform: "node",
  })
  const loaded = { exports: {} }
  new Function("module", "exports", "require", code)(
    loaded,
    loaded.exports,
    (id) => (id === "electron" ? {} : require(id))
  )
  return loaded.exports
}

test(
  "读出 Chromium 登录库：解开能解的，跳过「从不保存」和联合登录，数出解不开的",
  { skip: process.platform === "win32" },
  async () => {
    const { readChromiumBrowserPasswords } = await loadImporter()
    const root = mkdtempSync(join(tmpdir(), "berth-chromium-import-test-"))
    try {
      const key = pbkdf2Sync("secret", "saltysalt", 1, 16, "sha1")
      const seal = (text) => {
        const cipher = createCipheriv("aes-128-cbc", key, Buffer.alloc(16, " "))
        return Buffer.concat([
          Buffer.from("v10"),
          cipher.update(text),
          cipher.final(),
        ])
      }
      mkdirSync(join(root, "Default"))
      const database = new DatabaseSync(join(root, "Default", "Login Data"))
      database.exec(
        "CREATE TABLE logins (origin_url TEXT, username_value TEXT, password_value BLOB, blacklisted_by_user INTEGER, scheme INTEGER, date_created INTEGER)"
      )
      const insert = database.prepare(
        "INSERT INTO logins VALUES (?, ?, ?, ?, 0, 13300000000000000)"
      )
      insert.run("https://a.test/login", "alice", seal("pässword"), 0)
      insert.run("https://never.test/", "", Buffer.alloc(0), 1)
      insert.run("https://google.test/", "sso", Buffer.alloc(0), 0)
      insert.run("https://b.test/", "bob", Buffer.from("v20xxxxxxxx"), 0)
      database.close()

      const result = await readChromiumBrowserPasswords({
        browserFamily: "chrome",
        profileDirectory: "Default",
        rootPath: root,
        getKey: async () => ({
          mode: "aes-128-cbc",
          keysByVersion: { v10: key },
        }),
      })
      assert.partialDeepStrictEqual(result, {
        ok: true,
        undecryptable: 1,
        rows: [
          {
            origin: "https://a.test/login",
            username: "alice",
            password: "pässword",
          },
        ],
      })
      // 目录名来自界面参数，不能跳出浏览器自己的目录
      assert.deepEqual(
        await readChromiumBrowserPasswords({
          browserFamily: "chrome",
          profileDirectory: "../Default",
          rootPath: root,
        }),
        { ok: false, reason: "not-found" }
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
)
