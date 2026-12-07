import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const corePkgPath = require.resolve("@pptx-editor.dev/core/package.json")
const coreDir = path.dirname(corePkgPath)
const sourceCss = path.join(coreDir, "src", "styles", "editor.css")

if (!fs.existsSync(sourceCss)) {
  throw new Error(`Missing @pptx-editor.dev/core stylesheet: ${sourceCss}`)
}

const outputDir = path.resolve("public", "pptx-editor")
fs.rmSync(outputDir, { recursive: true, force: true })
fs.mkdirSync(outputDir, { recursive: true })
fs.copyFileSync(sourceCss, path.join(outputDir, "styles.css"))
