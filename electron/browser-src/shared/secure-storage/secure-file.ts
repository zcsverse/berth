import { randomBytes } from "node:crypto"
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { renameFileWithWindowsRetry } from "../file-write/windows-retry-file-operations"

/** 先写仅本用户可读写的临时文件再改名，中途失败不动原文件。 */
export function writeSecureFile(
  targetPath: string,
  contents: string | Buffer
): void {
  mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 })
  const tmpFile = `${targetPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
  try {
    writeFileSync(tmpFile, contents, { mode: 0o600, flush: true })
    // umask 只会去掉权限位，不会多给
    chmodSync(tmpFile, 0o600)
    renameFileWithWindowsRetry(tmpFile, targetPath)
  } catch (error) {
    rmSync(tmpFile, { force: true })
    throw error
  }
}
