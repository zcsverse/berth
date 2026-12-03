// `pnpm build:plugins notes` 把笔记本页面构建到 ../page/（不进 git），pdf.js 的字形表与标准字体随包拷到 page/pdfjs/。
import { cpSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const pdfjs = dirname(
  createRequire(import.meta.url).resolve("pdfjs-dist/package.json")
)

const config = {
  root: here,
  base: "./",
  plugins: [
    {
      name: "pdfjs-assets",
      closeBundle() {
        for (const dir of ["cmaps", "standard_fonts"]) {
          cpSync(join(pdfjs, dir), join(here, "../page/pdfjs", dir), {
            recursive: true,
          })
        }
      },
    },
  ],
  build: {
    target: "esnext",
    outDir: "../page",
    emptyOutDir: true,
    chunkSizeWarningLimit: 4096,
  },
}

export default config
