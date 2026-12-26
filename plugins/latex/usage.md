---
name: latex
description: 编译 .tex、查论文的历史版本或写作要求时读。
---

# LaTeX

用户在 Berth 里用本插件编辑 `.tex` / `.bib`：编辑器工具栏「编译」调本机 `latexmk`、「记注意点」记下写作要求；左侧栏「论文」列出用户添加过的论文（用户点选的主文件及其所在文件夹，不按规则猜），选中一篇看它的历史（整个文件夹，含 `.sty`、图片、表格等，不含编译产物）：按写作时段合并，用户可事后给任意一段起名作里程碑；可任选两版对比、回退单个文件或整篇、把某一版下载成论文包 zip、生成两版之间的 latexdiff 对比 PDF；编辑器「这段的历史」看选中几行在哪些版本被改过。

## 编译

```bash
berth tools run latex private/compile.js <文件.tex>
```

- 主文件：文件在已添加的论文里就用用户选的主文件；否则文件开头 `% !TEX root = ../main.tex` > 文件自己含 `\documentclass` > 同目录或上一级里唯一含 `\documentclass` 的 `.tex`。
- 引擎：`% !TEX program = pdflatex|xelatex|lualatex`，缺省 xelatex。
- 输出 `<文件>:<行>: <错误>`，成功时打印 PDF 路径；PDF 与 `.aux` / `.log` 在主文件旁边。

## 改论文

哪些文件夹是论文只看用户在侧栏添加的，查看：

```bash
berth tools run latex private/papers.js        # 每行：论文文件夹 <Tab> 主文件
```

动手前先看最近几段改了什么（时间、里程碑、之前 Agent 写的说明、改动内容），接着上次的思路做，别重复或推翻用户刚定下的改动：

```bash
berth tools run latex private/history.js recent <论文里的文件或论文文件夹> [<段数，默认 3>]
```

直接改论文文件夹里的任何文件即可：改动停下 1 分钟后自动记成一版（一轮里改多个文件也只记一版），用户能对比并回退。
不在已添加论文里的文件不记版本；不要自己替用户添加论文，需要时请用户在侧栏「论文」里添加。
**每改完一轮，写一句说明**（改了什么、为什么），会显示在用户侧栏那一段上，下一个 Agent 用 `recent` 也能看到：

```bash
berth tools run latex private/history.js note <同上> "改写引言第二段，删掉 novel 等自夸词"
```

用户要求时才给版本起名作里程碑（如「投稿版」）；导出某一版的论文包：

```bash
berth tools run latex private/history.js save <同上> "<名字>"
berth tools run latex private/history.js list <同上>
berth tools run latex private/history.js export <同上> <版本号>   # 那一版的论文包 zip
```

重写一段之前先看它的历史，别把用户已经改掉的写法又改回去（编辑器「这段的历史」看的是同一份）：

```bash
berth tools run latex private/history.js passage <文件.tex> <起始行> [<结束行>]
```

## 注意点

论文文件夹里（没添加为论文时在主文件旁）的 `AGENTS.md`「## 注意点」是用户纠正过的写法，改论文前先读，每条都要遵守。
用户纠正你、或说「记下来」时，追加一条（同目录没有 `CLAUDE.md` 时会顺带建一个引用它）：

```bash
berth tools run latex private/notes.js add <文件.tex> "<注意点>"
```

- 只记模型自己推不出的：这篇的投稿要求、术语选择、用户的偏好与决定；一句话写清，不写通用常识。
- 编辑器工具栏「记注意点」也写进同一节；用户在你工作时新加的会放进你的输入框，收到后按它检查已经改过的部分。
