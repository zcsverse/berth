/**
 * 按需加载的代码块没下载到（断网、旧代码块已换代）。React.lazy 与打包器运行时都会记住这次失败，
 * 重新渲染不会再下载，只有整页重载能恢复。
 */
export function isChunkLoadError(error: unknown): boolean {
  return error instanceof Error && error.name === "ChunkLoadError"
}

/**
 * 错误边界接住的错误到不了 window：代码块加载失败再交出去一次，
 * 让远程页 shim（`remote/shim.js`）记日志并自动重载。
 */
export function reportChunkLoadError(error: unknown): void {
  if (isChunkLoadError(error)) reportError(error)
}
