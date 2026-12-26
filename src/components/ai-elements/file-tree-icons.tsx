import type { ComponentType, SVGProps } from "react"
import {
  BookOpen,
  Braces,
  Code2,
  CodeXml,
  Container,
  Database,
  FileArchive,
  FileAudio,
  FileCode2,
  FileDigit,
  FileIcon,
  FileImage,
  FileLock2,
  FileSliders,
  FileSpreadsheet,
  FileText,
  FileType,
  FileVideo,
  FolderArchive,
  FolderCheck,
  FolderCode,
  FolderGit2,
  FolderIcon,
  FolderOpenIcon,
  FolderRoot,
  GitBranch,
  KeyRound,
  Package,
  Palette,
  Scale,
  Sliders,
  SquareTerminal,
} from "lucide-react"

export type LucideIconComponent = ComponentType<
  SVGProps<SVGSVGElement> & { className?: string; size?: number | string }
>

/**
 * Office 文件的品牌风格图标：品牌色圆角方块（取 currentColor，颜色由 colorClass 决定）+ 白色字母。
 * lucide 没有 Office 品牌图标，字母用描边路径画，不依赖字体。
 */
function officeLetterIcon(
  letter: string,
  displayName: string
): LucideIconComponent {
  function OfficeLetterIcon({
    size = 24,
    ...props
  }: SVGProps<SVGSVGElement> & { size?: number | string }) {
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width={size}
        height={size}
        viewBox="0 0 24 24"
        aria-hidden="true"
        {...props}
      >
        <rect x="3" y="3" width="18" height="18" rx="3.5" fill="currentColor" />
        <path
          d={letter}
          fill="none"
          stroke="#fff"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    )
  }
  OfficeLetterIcon.displayName = displayName
  return OfficeLetterIcon
}

export const WordFileIcon = officeLetterIcon(
  "M7 8l2.2 8L12 10l2.8 6L17 8",
  "WordFileIcon"
)
export const ExcelFileIcon = officeLetterIcon(
  "M8.5 8l7 8M15.5 8l-7 8",
  "ExcelFileIcon"
)
export const PowerPointFileIcon = officeLetterIcon(
  "M9.5 17V7h3.5a3 3 0 0 1 0 6H9.5",
  "PowerPointFileIcon"
)

const WORD_ICON_CONFIG: IconStyleConfig = {
  icon: WordFileIcon,
  colorClass: "text-[#185abd] dark:text-[#4f8fea]",
}
const EXCEL_ICON_CONFIG: IconStyleConfig = {
  icon: ExcelFileIcon,
  colorClass: "text-[#107c41] dark:text-[#3fae6f]",
}
const POWERPOINT_ICON_CONFIG: IconStyleConfig = {
  icon: PowerPointFileIcon,
  colorClass: "text-[#c43e1c] dark:text-[#e8673f]",
}

export interface IconStyleConfig {
  icon: LucideIconComponent
  openIcon?: LucideIconComponent
  colorClass: string
}

/**
 * Maps exact lower-cased file names to specialized icon configurations.
 */
const EXACT_FILE_NAME_MAP: Record<string, IconStyleConfig> = {
  "package.json": {
    icon: Package,
    colorClass: "text-chart-3",
  },
  "package-lock.json": {
    icon: FileLock2,
    colorClass: "text-chart-3",
  },
  "pnpm-lock.yaml": {
    icon: FileLock2,
    colorClass: "text-chart-3",
  },
  "yarn.lock": {
    icon: FileLock2,
    colorClass: "text-info",
  },
  "cargo.toml": {
    icon: Package,
    colorClass: "text-primary",
  },
  "cargo.lock": {
    icon: FileLock2,
    colorClass: "text-primary",
  },
  "tsconfig.json": {
    icon: FileSliders,
    colorClass: "text-info",
  },
  "tsconfig.node.json": {
    icon: FileSliders,
    colorClass: "text-info",
  },
  "jsconfig.json": {
    icon: FileSliders,
    colorClass: "text-chart-3",
  },
  ".gitignore": {
    icon: GitBranch,
    colorClass: "text-primary",
  },
  ".gitmodules": {
    icon: GitBranch,
    colorClass: "text-primary",
  },
  ".gitattributes": {
    icon: GitBranch,
    colorClass: "text-primary",
  },
  dockerfile: {
    icon: Container,
    colorClass: "text-info",
  },
  "docker-compose.yml": {
    icon: Container,
    colorClass: "text-info",
  },
  "docker-compose.yaml": {
    icon: Container,
    colorClass: "text-info",
  },
  license: {
    icon: Scale,
    colorClass: "text-chart-3",
  },
  "license.md": {
    icon: Scale,
    colorClass: "text-chart-3",
  },
  "license.txt": {
    icon: Scale,
    colorClass: "text-chart-3",
  },
  "readme.md": {
    icon: BookOpen,
    colorClass: "text-info",
  },
  readme: {
    icon: BookOpen,
    colorClass: "text-info",
  },
  "tauri.conf.json": {
    icon: FileSliders,
    colorClass: "text-chart-3",
  },
  "components.json": {
    icon: FileSliders,
    colorClass: "text-chart-4",
  },
  "vite.config.ts": {
    icon: FileSliders,
    colorClass: "text-chart-4",
  },
  "vite.config.js": {
    icon: FileSliders,
    colorClass: "text-chart-4",
  },
  "next.config.ts": {
    icon: FileSliders,
    colorClass: "text-muted-foreground",
  },
  "next.config.js": {
    icon: FileSliders,
    colorClass: "text-muted-foreground",
  },
  "next.config.mjs": {
    icon: FileSliders,
    colorClass: "text-muted-foreground",
  },
}

/**
 * Maps file extension to specialized icon configurations.
 */
const EXTENSION_MAP: Record<string, IconStyleConfig> = {
  // TypeScript & React
  ts: {
    icon: FileCode2,
    colorClass: "text-info",
  },
  tsx: {
    icon: Code2,
    colorClass: "text-info",
  },
  // JavaScript & React
  js: {
    icon: FileCode2,
    colorClass: "text-chart-3",
  },
  jsx: {
    icon: Code2,
    colorClass: "text-info",
  },
  mjs: {
    icon: FileCode2,
    colorClass: "text-chart-3",
  },
  cjs: {
    icon: FileCode2,
    colorClass: "text-chart-3",
  },
  // Systems & backend
  rs: {
    icon: FileCode2,
    colorClass: "text-primary",
  },
  py: {
    icon: FileCode2,
    colorClass: "text-info",
  },
  pyc: {
    icon: FileDigit,
    colorClass: "text-muted-foreground/60",
  },
  go: {
    icon: FileCode2,
    colorClass: "text-info",
  },
  c: {
    icon: FileCode2,
    colorClass: "text-muted-foreground",
  },
  cpp: {
    icon: FileCode2,
    colorClass: "text-chart-4",
  },
  h: {
    icon: FileCode2,
    colorClass: "text-chart-4",
  },
  hpp: {
    icon: FileCode2,
    colorClass: "text-chart-4",
  },
  java: {
    icon: FileCode2,
    colorClass: "text-chart-3",
  },
  kt: {
    icon: FileCode2,
    colorClass: "text-chart-4",
  },
  kts: {
    icon: FileCode2,
    colorClass: "text-chart-4",
  },
  rb: {
    icon: FileCode2,
    colorClass: "text-chart-4",
  },
  php: {
    icon: FileCode2,
    colorClass: "text-info",
  },
  swift: {
    icon: FileCode2,
    colorClass: "text-primary",
  },
  dart: {
    icon: FileCode2,
    colorClass: "text-success",
  },
  // Web markup & styling
  html: {
    icon: CodeXml,
    colorClass: "text-primary",
  },
  htm: {
    icon: CodeXml,
    colorClass: "text-primary",
  },
  xml: {
    icon: CodeXml,
    colorClass: "text-chart-3",
  },
  svg: {
    icon: FileImage,
    colorClass: "text-primary",
  },
  css: {
    icon: Palette,
    colorClass: "text-chart-4",
  },
  scss: {
    icon: Palette,
    colorClass: "text-chart-4",
  },
  sass: {
    icon: Palette,
    colorClass: "text-chart-4",
  },
  less: {
    icon: Palette,
    colorClass: "text-info",
  },
  // Data, config & serializers
  json: {
    icon: Braces,
    colorClass: "text-chart-3",
  },
  jsonc: {
    icon: Braces,
    colorClass: "text-chart-3",
  },
  json5: {
    icon: Braces,
    colorClass: "text-chart-3",
  },
  yaml: {
    icon: Sliders,
    colorClass: "text-chart-4",
  },
  yml: {
    icon: Sliders,
    colorClass: "text-chart-4",
  },
  toml: {
    icon: Sliders,
    colorClass: "text-primary",
  },
  ini: {
    icon: Sliders,
    colorClass: "text-muted-foreground",
  },
  env: {
    icon: KeyRound,
    colorClass: "text-chart-3",
  },
  properties: {
    icon: Sliders,
    colorClass: "text-muted-foreground",
  },
  // Shell scripts
  sh: {
    icon: SquareTerminal,
    colorClass: "text-success",
  },
  bash: {
    icon: SquareTerminal,
    colorClass: "text-success",
  },
  zsh: {
    icon: SquareTerminal,
    colorClass: "text-success",
  },
  fish: {
    icon: SquareTerminal,
    colorClass: "text-success",
  },
  bat: {
    icon: SquareTerminal,
    colorClass: "text-muted-foreground",
  },
  cmd: {
    icon: SquareTerminal,
    colorClass: "text-muted-foreground",
  },
  ps1: {
    icon: SquareTerminal,
    colorClass: "text-info",
  },
  // Documents & notes
  md: {
    icon: FileText,
    colorClass: "text-info",
  },
  mdx: {
    icon: FileText,
    colorClass: "text-info",
  },
  txt: {
    icon: FileText,
    colorClass: "text-muted-foreground",
  },
  pdf: {
    icon: FileText,
    colorClass: "text-chart-4",
  },
  doc: WORD_ICON_CONFIG,
  docx: WORD_ICON_CONFIG,
  csv: {
    icon: FileSpreadsheet,
    colorClass: "text-success",
  },
  xlsx: EXCEL_ICON_CONFIG,
  xls: EXCEL_ICON_CONFIG,
  pptx: POWERPOINT_ICON_CONFIG,
  ppt: POWERPOINT_ICON_CONFIG,
  sql: {
    icon: Database,
    colorClass: "text-info",
  },
  // Images
  png: {
    icon: FileImage,
    colorClass: "text-chart-4",
  },
  jpg: {
    icon: FileImage,
    colorClass: "text-chart-4",
  },
  jpeg: {
    icon: FileImage,
    colorClass: "text-chart-4",
  },
  gif: {
    icon: FileImage,
    colorClass: "text-chart-4",
  },
  webp: {
    icon: FileImage,
    colorClass: "text-chart-4",
  },
  ico: {
    icon: FileImage,
    colorClass: "text-chart-4",
  },
  bmp: {
    icon: FileImage,
    colorClass: "text-chart-4",
  },
  // Audio / Video
  mp3: {
    icon: FileAudio,
    colorClass: "text-chart-4",
  },
  wav: {
    icon: FileAudio,
    colorClass: "text-chart-4",
  },
  ogg: {
    icon: FileAudio,
    colorClass: "text-chart-4",
  },
  flac: {
    icon: FileAudio,
    colorClass: "text-chart-4",
  },
  mp4: {
    icon: FileVideo,
    colorClass: "text-chart-4",
  },
  mkv: {
    icon: FileVideo,
    colorClass: "text-chart-4",
  },
  webm: {
    icon: FileVideo,
    colorClass: "text-chart-4",
  },
  mov: {
    icon: FileVideo,
    colorClass: "text-chart-4",
  },
  // Archives
  zip: {
    icon: FileArchive,
    colorClass: "text-chart-3",
  },
  tar: {
    icon: FileArchive,
    colorClass: "text-chart-3",
  },
  gz: {
    icon: FileArchive,
    colorClass: "text-chart-3",
  },
  "7z": {
    icon: FileArchive,
    colorClass: "text-chart-3",
  },
  rar: {
    icon: FileArchive,
    colorClass: "text-chart-3",
  },
  // Fonts
  woff: {
    icon: FileType,
    colorClass: "text-muted-foreground",
  },
  woff2: {
    icon: FileType,
    colorClass: "text-muted-foreground",
  },
  ttf: {
    icon: FileType,
    colorClass: "text-muted-foreground",
  },
  otf: {
    icon: FileType,
    colorClass: "text-muted-foreground",
  },
}

/**
 * Maps specialized directory names to tailored folder icons.
 */
const SPECIAL_FOLDER_MAP: Record<string, IconStyleConfig> = {
  ".git": {
    icon: FolderGit2,
    colorClass: "text-chart-3",
  },
  ".github": {
    icon: FolderGit2,
    colorClass: "text-chart-3",
  },
  node_modules: {
    icon: FolderArchive,
    colorClass: "text-muted-foreground/60",
  },
  target: {
    icon: FolderArchive,
    colorClass: "text-muted-foreground/60",
  },
  dist: {
    icon: FolderArchive,
    colorClass: "text-muted-foreground/60",
  },
  build: {
    icon: FolderArchive,
    colorClass: "text-muted-foreground/60",
  },
  ".next": {
    icon: FolderArchive,
    colorClass: "text-muted-foreground/60",
  },
  ".turbo": {
    icon: FolderArchive,
    colorClass: "text-muted-foreground/60",
  },
  src: {
    icon: FolderCode,
    colorClass: "text-chart-3",
  },
  app: {
    icon: FolderCode,
    colorClass: "text-chart-3",
  },
  components: {
    icon: FolderCode,
    colorClass: "text-chart-3",
  },
  lib: {
    icon: FolderCode,
    colorClass: "text-chart-3",
  },
  packages: {
    icon: FolderCode,
    colorClass: "text-chart-3",
  },
  crates: {
    icon: FolderCode,
    colorClass: "text-chart-3",
  },
  docs: {
    icon: FolderRoot,
    colorClass: "text-chart-3",
  },
  documentation: {
    icon: FolderRoot,
    colorClass: "text-chart-3",
  },
  test: {
    icon: FolderCheck,
    colorClass: "text-chart-3",
  },
  tests: {
    icon: FolderCheck,
    colorClass: "text-chart-3",
  },
  __tests__: {
    icon: FolderCheck,
    colorClass: "text-chart-3",
  },
  spec: {
    icon: FolderCheck,
    colorClass: "text-chart-3",
  },
}

const DEFAULT_FILE_ICON_CONFIG: IconStyleConfig = {
  icon: FileIcon,
  colorClass: "text-muted-foreground/80",
}

const DEFAULT_FOLDER_ICON_CONFIG: IconStyleConfig = {
  icon: FolderIcon,
  openIcon: FolderOpenIcon,
  colorClass: "text-chart-3",
}

/**
 * Resolves an icon configuration for a given file name.
 */
export function getFileIconConfig(fileName: string): IconStyleConfig {
  const normalized = fileName.trim().toLowerCase()

  // 1. Direct exact file name match
  if (EXACT_FILE_NAME_MAP[normalized]) {
    return EXACT_FILE_NAME_MAP[normalized]
  }

  // 2. Environment file variants (.env.local, .env.development, etc.)
  if (normalized.startsWith(".env")) {
    return {
      icon: KeyRound,
      colorClass: "text-chart-3",
    }
  }

  // 3. Double extension or single extension match
  // e.g. "foo.tar.gz" -> check "tar.gz", then "gz"
  const parts = normalized.split(".")
  if (parts.length > 2) {
    const doubleExt = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`
    if (EXTENSION_MAP[doubleExt]) {
      return EXTENSION_MAP[doubleExt]
    }
  }

  if (parts.length > 1) {
    const ext = parts[parts.length - 1]
    if (EXTENSION_MAP[ext]) {
      return EXTENSION_MAP[ext]
    }
  }

  return DEFAULT_FILE_ICON_CONFIG
}

/**
 * Resolves an icon configuration for a given folder name.
 */
export function getFolderIconConfig(folderName: string): IconStyleConfig {
  const normalized = folderName.trim().toLowerCase()

  if (SPECIAL_FOLDER_MAP[normalized]) {
    return SPECIAL_FOLDER_MAP[normalized]
  }

  return DEFAULT_FOLDER_ICON_CONFIG
}
