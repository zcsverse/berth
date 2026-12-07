import { createFileTreeEntry } from "@/lib/api"
import { extractAppCommandError } from "@/lib/app-error"
import { joinRootRel } from "@/lib/files/file-open-target"

/** 在项目根按 `<stem><ext>`（重名依次 `<stem>-2` …）调用创建函数，返回绝对路径。 */
export async function createUniqueRootEntry(
  rootPath: string,
  stem: string,
  ext: string,
  createEntry: (name: string) => Promise<string>
): Promise<string> {
  for (let index = 1; index <= 99; index += 1) {
    const name = index === 1 ? `${stem}${ext}` : `${stem}-${index}${ext}`
    try {
      return joinRootRel(rootPath, await createEntry(name))
    } catch (error) {
      if (extractAppCommandError(error)?.code !== "already_exists") throw error
    }
  }
  throw new Error(`Could not create a unique ${ext} file`)
}

/** 在项目根建空文件 `<stem><ext>`（重名依次 `<stem>-2` …），返回绝对路径。 */
export async function createUniqueRootFile(
  rootPath: string,
  stem: string,
  ext: string
): Promise<string> {
  return createUniqueRootEntry(rootPath, stem, ext, (name) =>
    createFileTreeEntry(rootPath, "", name, "file")
  )
}
