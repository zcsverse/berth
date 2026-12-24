# 知识库

只在用户明确要求时检索、整理或写入；只要求解读时直接回答，不入库。

所有设备共用一个知识库：未入网时在本机，入网后以 Hub 为准。人和 Agent 读写同一份，不读写项目里的 Markdown 目录。

## 命令

- 检索：`berth knowledge search <词>`（`--type <目录>` 只看该目录及子目录）；读全文与版本号：`berth knowledge show <标题> --json`。
- 新增：`berth knowledge save --title <标题>`，正文从标准输入传入；`--folder <目录>` 放进目录，`/` 分层（如 `设计/同步`），不存在即新建，修改时不给则保留原目录。修改时同时带 `--id` 和 `--base-rev`（刚读到的版本号）；删除：`berth knowledge delete --id <ID> --base-rev 1`（版本号换成刚读到的值）。冲突时重新读取，不直接覆盖。断线时只读。
- 原件链接：原件放进本机资料目录 `$BERTH_HOME/knowledge-files/`，`berth knowledge link <文件>` 生成链接（PDF 指定页加 `--page 3`），写在文章文末。公开网页直接写普通链接。
- 会话摘要：`berth knowledge digest`，本项目的 Agent 会话（只要某时间之后的加 `--since <RFC 3339 时间>`）；`truncated: true` 时用输出的 `next_since` 续读。

## 文章格式

- 标题说清问题，首段直接给结论；一篇讲一件事。
- 可选放进一个目录（`--folder`），先 `search` 看已有目录，能归入就不新建；列表摘要从正文自动生成，不手写。
- 来源写在文末。不粘贴整段对话、全文提取或执行日志；不写密钥与隐私。

## 整理纪律

1. 先查有没有同题文章，有新证据优先补充原文；合并、删除或改写重要结论前先问用户。
2. 区分原文发现、用户观点和 Agent 推断；没读到原文就说明，不凭文件名补结论。
3. 不定时扫描、不自动生成、不擅自重分类。
4. 用户以后都要遵守的要求不写这里：告诉用户，放专家提示词（跨项目）或项目 `AGENTS.md`（项目级）。

**整理指定会话**（用户点名某几个会话）：`berth project . session list`（`--agent` / `--checkout <目录名>` 筛选）找到会话，
`berth project . session show <id> --agent <tool id>` 读全文（长会话先 `--tail 20`，再 `--grep <词>`），按上面的纪律写入。

## 把文件和网页存进知识库

1. 先 `search` 有没有同题文章：有就补充它（带 `--id` 和 `--base-rev`），没有再新建。
2. 存的是提炼后的笔记：结论、要点、用户关心的问题。不塞全文，也不逐段翻译。
3. 每条要点写明出处页码；文末写原件链接（见上，PDF 用 `--page` 指到页）。原件不在资料目录时先复制进去，不移动用户的文件。

```
mkdir -p "$BERTH_HOME/knowledge-files" && cp <文件> "$BERTH_HOME/knowledge-files/"
berth knowledge link "$BERTH_HOME/knowledge-files/<文件名>" --page 3     # 要写完整路径
```

各种来源怎么读到文字：

| 来源 | 做法 |
|---|---|
| PDF | 已在 Berth 打开的，用 `berth_list` 给的文字版路径（含分页行号）；没打开的 `pdftotext -layout <文件> -`，换页符分隔各页 |
| Word / PPT / Excel | `berth_office` 的 `inspect`、`read` |
| 网页 | 用 Agent 自己的网页工具或 `berth_browser` 读，提炼后文末写网址。用户要存网页原文时，先在 Berth 浏览器里打开，再 `berth source capture --folder <目录> --json`（自动去重，存图片和离线原件） |
| 会话 | 见「整理指定会话」 |

- 抽出来没有文字的 PDF 是扫描版：告诉用户读不了，请其换带文字层的版本，不要凭文件名写内容。
- 用户给的是一个文件夹：先列出文件、篇数和打算放的目录，用户确认后再逐篇处理。
