"use strict"

const fs = require("node:fs")
const path = require("node:path")
const esbuild = require("esbuild")

const ELECTRON_DIR = path.resolve(__dirname, "..")
const ENTRY_FILE = path.join(__dirname, "article-extractor-entry.mjs")
const OUT_FILE = path.join(ELECTRON_DIR, "article-extractor-bundle.cjs")

/**
 * 将浏览器侧正文提取逻辑（defuddle + turndown + turndown-plugin-gfm + dompurify）
 * 打包为单文件 IIFE 字符串并输出为 electron/article-extractor-bundle.cjs，
 * 供 webContents.executeJavaScript 离线注入执行。
 */
async function buildBundle() {
  const result = await esbuild.build({
    entryPoints: [ENTRY_FILE],
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: ["chrome124"],
    minify: true,
    legalComments: "none",
  })

  if (!result.outputFiles || result.outputFiles.length === 0) {
    throw new Error("esbuild produced no output for article extractor")
  }

  const iifeCode = result.outputFiles[0].text.trim()
  const moduleSource = [
    "/* eslint-disable */",
    '"use strict"',
    "",
    "// 本文件由 electron/scripts/build-article-extractor.cjs 自动生成，请勿手工编辑。",
    `const ARTICLE_EXTRACTOR_IIFE = ${JSON.stringify(iifeCode)}`,
    "",
    "/** 构造可直接传入 webContents.executeJavaScript 的自包含正文提取脚本。 */",
    "function buildExtractArticleScript(options = {}) {",
    "  const optsJson = JSON.stringify({",
    "    includeCleanHtml: options.includeCleanHtml !== false,",
    "    maxTextChars:",
    '      typeof options.maxTextChars === "number" &&',
    "      Number.isFinite(options.maxTextChars) &&",
    "      options.maxTextChars > 0",
    "        ? Math.round(options.maxTextChars)",
    "        : undefined,",
    "  })",
    '  return `(() => { if (typeof globalThis.__berthExtractArticle !== "function") { ${ARTICLE_EXTRACTOR_IIFE} } return globalThis.__berthExtractArticle(${optsJson}); })()`',
    "}",
    "",
    "module.exports = {",
    "  ARTICLE_EXTRACTOR_IIFE,",
    "  buildExtractArticleScript,",
    "}",
    "",
  ].join("\n")

  fs.writeFileSync(OUT_FILE, moduleSource, "utf8")
  const sizeKb = (Buffer.byteLength(moduleSource, "utf8") / 1024).toFixed(1)
  console.log(`[build-article-extractor] wrote ${OUT_FILE} (${sizeKb} KB)`)
}

buildBundle().catch((err) => {
  console.error(`[build-article-extractor] FAILED: ${err?.message || err}`)
  process.exit(1)
})
