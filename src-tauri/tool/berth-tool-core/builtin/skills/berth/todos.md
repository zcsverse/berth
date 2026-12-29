# 待办、终端与文件

## 待办

用户个人的待办。看用 `berth_list`：不带参数列出没做完的，带 `find` 写标题或 id 给那一条的正文。改用下面的命令，输出都是 JSON。

帮用户做一条待办前，不清楚的先自己查；查不到的一次问完，不要一个个追问。问清后写回这条待办：要什么、做到什么算完、用到哪些文件；做完用 `append-log` 写一句结果。

```
berth todo list --view today                       # today / scheduled / all；可加 --status open、--project <路径>
berth todo read <id>
berth todo create <标题> --due 2026-01-31 --text <正文>
berth todo update <id> --status done               # 只改给出的字段；--due '' 清空
berth todo append-log <id> <一句话结果>              # 记到正文末尾，不动用户写的内容
berth todo delete <id>                             # 用户要求时才删
```

排多天的计划：每天要做的各建一条，带 `--due`，会显示在待办的日历上；用户可能拖动改期，调整前先 `list`。正文里用行内代码写资料的完整路径，用户点一下就打开，PDF 可以指到页：`` `/路径/真题.pdf#page=3` ``。

待办只记要做的事，不放资料。长期的事（比如学一样东西）是一个项目：文章、PDF、网址清单、错题都是项目文件夹里的文件，待办只写当下要做的那一条，用 `--project <路径>` 关联它，不把文件目录抄成清单。用户要加资料时放进那个文件夹，网页把网址记进里面的清单，待办不动。

`--text -` 从标准输入读多行正文。改正文前先 `read`，更新时带 `--base-rev <读到的 revision>`；提示已被改动就重新读，不要覆盖。

## 终端与文件

- 看终端和发输入用 MCP 工具；新开 `berth terminal create --project .`（加 `--agent <工具>` 启动 Agent），关闭 `berth terminal close -t <终端>`
- 在 Berth 里给用户打开文件：`berth open <路径>:<行号>`
- 项目的各个检出：`berth project . member ls`
- 没有 Berth MCP 工具的会话：`berth terminal ls`、`berth terminal capture -t <终端>`、`berth terminal send -t <终端> --text <命令>`（回车另发 `--key Enter`）

## 整理空间

侧栏里一个空间放若干项目，其中一个是主项目。先用 `berth_list` 带 `find: "空间"` 看现状。

```
berth space add <空间> <项目>       # 项目原来在别的空间就移过来；新目录给绝对路径
berth space main <项目>
berth space rename <空间> <新名称>
berth space remove <项目>           # 移出 Berth 并关掉它的终端和标签，不删文件
```

`remove` 不带 `--yes` 只说明会关掉什么：把这句转告用户，同意后再加 `--yes`。

## 读别的会话

先 `berth project . session ls`，再 `berth project . session show <会话id>`：默认最多 16 KB，长会话先加 `--tail 20`，再按需 `--grep <词>`；`--user-only` 只看用户发言。
