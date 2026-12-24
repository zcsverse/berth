import { copyFileSync, renameSync } from "node:fs"

const DEFAULT_ATTEMPTS = 6

export function renameFileWithWindowsRetry(
  source: string,
  target: string
): void {
  runFileOperationWithWindowsRetry(() => renameSync(source, target))
}

export function copyFileWithWindowsRetry(source: string, target: string): void {
  runFileOperationWithWindowsRetry(() => copyFileSync(source, target))
}

function runFileOperationWithWindowsRetry(operation: () => void): void {
  for (let attempt = 1; ; attempt++) {
    try {
      operation()
      return
    } catch (error) {
      if (shouldRetryFileOperation(error, attempt)) {
        sleepSync(attempt * 50)
        continue
      }
      throw error
    }
  }
}

function shouldRetryFileOperation(
  error: unknown,
  attempt: number,
  attempts = DEFAULT_ATTEMPTS
): boolean {
  return (
    process.platform === "win32" &&
    attempt < attempts &&
    error instanceof Error &&
    "code" in error &&
    (error.code === "EPERM" ||
      error.code === "EACCES" ||
      error.code === "EBUSY")
  )
}

// Sync atomic-write callers require blocking backoff; park the thread instead of busy-spinning.
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4))
function sleepSync(ms: number): void {
  Atomics.wait(sleepBuffer, 0, 0, ms)
}
