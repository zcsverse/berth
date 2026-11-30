// LaTeX 高亮与补全。高亮用 CodeMirror 自带的 StreamLanguage 写一个小 tokenizer
// （codemirror-lang-latex 是 AGPL，不能打进 Apache-2.0 的 Berth）；补全是常用命令 / 环境表，
// 加上本文件里的 \label 和引用的 .bib 里的条目。
import { StreamLanguage, HighlightStyle } from "@codemirror/language"
import { snippet } from "@codemirror/autocomplete"
import { tags } from "@lezer/highlight"

const SECTIONS =
  /^\\(part|chapter|section|subsection|subsubsection|paragraph|subparagraph)\*?/

// 数学模式的收尾符号：`$`、`$$`、`\]`、`\)`
const MATH_OPEN = [
  ["$$", "$$"],
  ["$", "$"],
  ["\\[", "\\]"],
  ["\\(", "\\)"],
]

export const latexLanguage = StreamLanguage.define({
  name: "latex",
  startState: () => ({ math: null, env: false }),
  copyState: (state) => ({ ...state }),
  token(stream, state) {
    if (state.env) {
      // \begin{xxx} 里的环境名
      state.env = false
      if (stream.match(/^\{[^}\n]*\}/)) return "typeName"
    }
    if (stream.peek() === "%") {
      stream.skipToEnd()
      return "comment"
    }
    if (state.math && stream.match(state.math)) {
      state.math = null
      return "keyword"
    }
    if (!state.math) {
      for (const [open, close] of MATH_OPEN)
        if (stream.match(open)) {
          state.math = close
          return "keyword"
        }
    }
    if (stream.match(/^\\(begin|end)\b/)) {
      state.env = true
      return "keyword"
    }
    if (stream.match(SECTIONS)) return "heading"
    if (stream.match(/^\\(?:[A-Za-z@]+\*?|.)/))
      return state.math ? "operator" : "keyword"
    if (stream.match(/^[{}[\]]/)) return "bracket"
    stream.next()
    return state.math ? "string" : null
  },
  languageData: { commentTokens: { line: "%" } },
})

// 颜色走宿主主题变量；数学的颜色在 style.css 里按明暗主题定义
export const latexHighlight = HighlightStyle.define([
  {
    tag: tags.comment,
    color: "var(--berth-muted-foreground)",
    fontStyle: "italic",
  },
  { tag: tags.keyword, color: "var(--berth-primary)" },
  { tag: tags.heading, color: "var(--berth-primary)", fontWeight: "600" },
  { tag: tags.typeName, color: "var(--latex-env)" },
  { tag: [tags.string, tags.operator], color: "var(--latex-math)" },
  { tag: tags.bracket, color: "var(--berth-muted-foreground)" },
])

const COMMANDS = [
  "section",
  "subsection",
  "subsubsection",
  "paragraph",
  "chapter",
  "part",
  "label",
  "ref",
  "eqref",
  "autoref",
  "cref",
  "Cref",
  "pageref",
  "cite",
  "citep",
  "citet",
  "footnote",
  "caption",
  "centering",
  "textbf",
  "textit",
  "emph",
  "underline",
  "texttt",
  "textsc",
  "textrm",
  "item",
  "usepackage",
  "documentclass",
  "title",
  "author",
  "date",
  "maketitle",
  "tableofcontents",
  "listoffigures",
  "listoftables",
  "appendix",
  "newcommand",
  "renewcommand",
  "input",
  "include",
  "includegraphics",
  "bibliography",
  "bibliographystyle",
  "addbibresource",
  "printbibliography",
  "url",
  "href",
  "hline",
  "toprule",
  "midrule",
  "bottomrule",
  "multicolumn",
  "multirow",
  "vspace",
  "hspace",
  "noindent",
  "newpage",
  "clearpage",
  "linewidth",
  "textwidth",
  "frac",
  "dfrac",
  "sqrt",
  "sum",
  "prod",
  "int",
  "lim",
  "infty",
  "partial",
  "left",
  "right",
  "mathbb",
  "mathcal",
  "mathrm",
  "mathbf",
  "boldsymbol",
  "operatorname",
  "text",
  "cdot",
  "times",
  "leq",
  "geq",
  "neq",
  "approx",
  "in",
  "subset",
  "forall",
  "exists",
  "nabla",
  "hat",
  "bar",
  "tilde",
  "alpha",
  "beta",
  "gamma",
  "delta",
  "epsilon",
  "varepsilon",
  "theta",
  "lambda",
  "mu",
  "sigma",
  "phi",
  "varphi",
  "omega",
  "Omega",
  "Delta",
  "Sigma",
]

const ENVIRONMENTS = [
  "figure",
  "figure*",
  "table",
  "table*",
  "tabular",
  "equation",
  "equation*",
  "align",
  "align*",
  "gather",
  "cases",
  "itemize",
  "enumerate",
  "description",
  "abstract",
  "theorem",
  "lemma",
  "definition",
  "proof",
  "corollary",
  "minipage",
  "center",
  "subfigure",
  "algorithm",
  "algorithmic",
  "lstlisting",
  "verbatim",
  "matrix",
  "pmatrix",
  "bmatrix",
  "quote",
  "document",
]

const REF_COMMANDS = /\\(?:ref|eqref|autoref|cref|Cref|pageref|label)\{[^}]*$/
const CITE_COMMANDS = /\\(?:cite[a-zA-Z]*|nocite)\{(?:[^}]*,)?[^},]*$/

/** 文中的 \label{…}。ponytail: 只扫当前文件，多文件论文的 label 要跨文件时再扫主文件引入的部分 */
export function labelsOf(text) {
  return [
    ...new Set([...text.matchAll(/\\label\{([^}]+)\}/g)].map((m) => m[1])),
  ]
}

/** .bib 里的条目 key。 */
export function bibKeys(text) {
  return [...text.matchAll(/@\w+\s*\{\s*([^,\s]+)\s*,/g)]
    .map((m) => m[1])
    .filter((key) => !/^(comment|string|preamble)$/i.test(key))
}

/** 文中引用的 .bib：\bibliography{a,b}、\addbibresource{x.bib}；相对文件所在目录。 */
export function bibFilesOf(text) {
  const names = []
  for (const m of text.matchAll(
    /\\(?:bibliography|addbibresource)(?:\[[^\]]*\])?\{([^}]+)\}/g
  ))
    for (const name of m[1].split(","))
      if (name.trim()) names.push(name.trim().replace(/(\.bib)?$/, ".bib"))
  return names
}

/** `loadCiteKeys()` 返回当前能引用的 key（调用方负责缓存）。 */
export function latexCompletions(loadCiteKeys) {
  const commands = COMMANDS.map((name) => ({
    label: `\\${name}`,
    type: "keyword",
  }))
  const environments = ENVIRONMENTS.map((name) => {
    const insert = snippet(`${name}}\n\t\${}\n\\end{${name}}`)
    return {
      label: name,
      type: "type",
      // 自动补全括号已插入的 `}` 一起替换掉，免得成 `figure}}`
      apply: (view, completion, from, to) =>
        insert(
          view,
          completion,
          from,
          view.state.sliceDoc(to, to + 1) === "}" ? to + 1 : to
        ),
    }
  })
  return async (context) => {
    const before = context.state.sliceDoc(
      context.state.doc.lineAt(context.pos).from,
      context.pos
    )
    const word = context.matchBefore(/[^{},\s]*/)
    if (/\\begin\{[^}]*$/.test(before))
      return { from: word.from, options: environments }
    if (REF_COMMANDS.test(before))
      return {
        from: word.from,
        options: labelsOf(context.state.doc.toString()).map((label) => ({
          label,
          type: "variable",
        })),
      }
    if (CITE_COMMANDS.test(before))
      return {
        from: word.from,
        options: (await loadCiteKeys()).map((key) => ({
          label: key,
          type: "text",
        })),
      }
    const command = context.matchBefore(/\\[A-Za-z]*/)
    if (!command || (command.from === command.to && !context.explicit))
      return null
    return { from: command.from, options: commands, validFor: /^\\[A-Za-z]*$/ }
  }
}
