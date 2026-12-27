import { isPathUnderRoot, normalizeAbsPath } from "@/lib/files/file-open-target"
import { deviceOf, hostPath } from "@/lib/transport/device"
import type {
  EditorReference,
  EditorReferenceTarget,
  PathProjection,
} from "./types"

/** 文件在终端里怎么写：同一台设备上、工作目录内写相对路径，否则写那台设备上的绝对路径。 */
export function projectReferencePath(
  reference: EditorReference,
  target: Extract<
    EditorReferenceTarget,
    { kind: "agent-terminal" | "shell-terminal" }
  >
): PathProjection {
  if (
    reference.sourceBackendInstanceId !== target.backendInstanceId ||
    deviceOf(reference.absolutePath) !== deviceOf(target.terminalId)
  ) {
    return { kind: "unreachable", reason: "backend-mismatch" }
  }
  const path = normalizeAbsolutePath(reference.absolutePath)
  const cwd = normalizeAbsolutePath(target.cwd)
  if (path === cwd) return { kind: "reachable", path: ".", absolute: false }
  if (isPathUnderRoot(path, cwd)) {
    return {
      kind: "reachable",
      path: path.slice(cwd.length).replace(/^\/+/, ""),
      absolute: false,
    }
  }
  return { kind: "reachable", path, absolute: true }
}

export function normalizeAbsolutePath(path: string): string {
  return normalizeAbsPath(hostPath(path))
}
