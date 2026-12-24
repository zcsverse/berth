import { execFile } from "node:child_process"

export type ProcessResult = {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}

/** 跑一个系统命令并收集输出；失败看 `code`，不抛错。 */
export function runProcess(input: {
  program: string
  args: readonly string[]
  timeoutMs: number
}): Promise<ProcessResult> {
  return new Promise((resolve) => {
    execFile(
      input.program,
      [...input.args],
      { timeout: input.timeoutMs, encoding: "utf8" },
      (error, stdout, stderr) =>
        resolve({
          code: error
            ? typeof error.code === "number"
              ? error.code
              : null
            : 0,
          stdout,
          stderr,
          timedOut: error?.killed === true,
        })
    )
  })
}
