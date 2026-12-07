import { officeCreateDocument, type OfficeFormat } from "@/lib/api"
import {
  createUniqueRootEntry,
  createUniqueRootFile,
} from "@/lib/files/create-unique-root-file"
import { localizedTitle, type PluginEditor } from "@/lib/plugins/plugin-views"

/** 新建文件的底层创建策略：空文本文件或标准空白 Office OOXML 文档。 */
export type FileCreationStrategy =
  | { readonly kind: "empty" }
  | { readonly kind: "office"; readonly format: OfficeFormat }

/** 内置新建预设的静态定义（标签由 i18n `Folder.fileTreeTab.createDialog.<key>` 提供）。 */
export interface BuiltinFileCreationPreset {
  readonly key: "markdown" | "notebook" | "docx" | "pptx" | "xlsx"
  readonly stem: string
  readonly ext: string
  readonly strategy: FileCreationStrategy
}

/** 面向 `+` 新建菜单的统一预设项（包含内置与插件编辑器 `new` 预设）。 */
export interface FileCreationPreset {
  readonly key: string
  readonly label: string
  readonly stem: string
  readonly ext: string
  readonly strategy: FileCreationStrategy
}

/** 工作区 `+` 新建菜单的内置预设权威列表。 */
export const BUILTIN_FILE_CREATION_PRESETS: readonly BuiltinFileCreationPreset[] =
  [
    {
      key: "markdown",
      stem: "untitled",
      ext: ".md",
      strategy: { kind: "empty" },
    },
    {
      key: "notebook",
      stem: "note",
      ext: ".note.md",
      strategy: { kind: "empty" },
    },
    {
      key: "docx",
      stem: "document",
      ext: ".docx",
      strategy: { kind: "office", format: "docx" },
    },
    {
      key: "pptx",
      stem: "slides",
      ext: ".pptx",
      strategy: { kind: "office", format: "pptx" },
    },
    {
      key: "xlsx",
      stem: "sheet",
      ext: ".xlsx",
      strategy: { kind: "office", format: "xlsx" },
    },
  ] as const

/** 插件编辑器的 `new` 项：按编辑器后缀切成 stem + ext（如 `drawing.excalidraw.md`）。 */
export function pluginFileCreationPresets(
  editors: readonly PluginEditor[],
  locale: string
): FileCreationPreset[] {
  return editors.flatMap((editor) =>
    editor.new.map((file) => {
      const lower = file.name.toLowerCase()
      const suffix =
        editor.suffixes
          .filter((candidate) => lower.endsWith(candidate))
          .sort((a, b) => b.length - a.length)[0] ??
        (file.name.includes(".") ? file.name.slice(file.name.indexOf(".")) : "")
      return {
        key: `${editor.plugin}/${editor.id}/${file.name}`,
        label: localizedTitle(file.title, locale),
        stem:
          file.name.slice(0, file.name.length - suffix.length) || "untitled",
        ext: file.name.slice(file.name.length - suffix.length),
        strategy: { kind: "empty" },
      }
    })
  )
}

/** 统一聚合内置与插件编辑器的新建文件预设列表。 */
export function listFileCreationPresets(options: {
  editors: readonly PluginEditor[]
  locale: string
  translateBuiltin: (key: BuiltinFileCreationPreset["key"]) => string
}): FileCreationPreset[] {
  const { editors, locale, translateBuiltin } = options
  return [
    ...BUILTIN_FILE_CREATION_PRESETS.map((preset) => ({
      ...preset,
      label: translateBuiltin(preset.key),
    })),
    ...pluginFileCreationPresets(editors, locale),
  ]
}

/** 根据用户输入（可为空）与预设后缀计算最终文件名前缀。 */
export function resolvePresetStem(
  preset: Pick<FileCreationPreset, "stem" | "ext">,
  rawName?: string
): string {
  const trimmed = rawName?.trim() ?? ""
  if (!trimmed) return preset.stem
  const stripped =
    preset.ext && trimmed.toLowerCase().endsWith(preset.ext.toLowerCase())
      ? trimmed.slice(0, -preset.ext.length)
      : trimmed
  return stripped || preset.stem
}

/** 按预设策略在项目根创建唯一文件，返回绝对路径。 */
export async function createFileFromPreset(
  rootPath: string,
  preset: Pick<FileCreationPreset, "stem" | "ext" | "strategy">,
  rawName?: string
): Promise<string> {
  const stem = resolvePresetStem(preset, rawName)
  if (preset.strategy.kind === "office") {
    const { format } = preset.strategy
    return createUniqueRootEntry(rootPath, stem, preset.ext, async (name) => {
      const created = await officeCreateDocument(rootPath, name, { format })
      return created.path
    })
  }
  return createUniqueRootFile(rootPath, stem, preset.ext)
}
