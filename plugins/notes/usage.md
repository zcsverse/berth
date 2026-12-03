# 手写笔记本

用户在 Berth 里用本插件记手写笔记：`.note.md` 文件在阅读区打开就是一本笔记本，一页页的纸（横线、方格、点阵、空白），也可以把 PDF 和图片导入成页面，直接在上面写。

## 文件格式

```markdown
# 笔记标题（文字区：普通 Markdown，插件原样保留）

识别出的文字、补充说明……

<!-- berth-note: 下面是手写数据，由「笔记」插件读写，不要手改 -->
```berth-note
{"v":1,"pages":[{"w":595,"h":842,"bg":{"kind":"paper","style":"lined"},"strokes":[…]}]}
```
```

- `pages[].bg`：`{kind:"paper", style}`、`{kind:"pdf", src, page}`（src 相对项目根，page 从 1 起）或 `{kind:"image", src}`。
- `strokes[]`：`{tool:"pen"|"highlighter", color, width, points:[x, y, 压力, …]}`，坐标是页面单位（A4 宽 595）。
- **只改文字区，不要动 berth-note 代码块。** 用户开着笔记本时，插件以页面里的笔迹为准，代码块被改了也会写回。

## 看手写内容

笔迹是坐标，读不出字。要看就渲染成图片（需要 Berth 窗口开着）：

```bash
berth tools run notes private/render.js <笔记.note.md> /tmp/note.png   # 相对路径按项目根
```

整本按页竖排成一张 PNG（最多 30 页），然后读这张图。

## 转文字

用户点笔记本工具栏的「转文字」时会交给你：渲染、看图、把识别结果用 Markdown 写进文字区（`<!-- berth-note` 那一行之前），按页分小节，公式用 LaTeX；文字区原有内容保留并更新。

## 新建一本

写一个只有文字区的 `.note.md`（或空文件）即可，插件打开时自动加一张横线纸；要给用户准备可手写的讲义，把讲义做成 PDF，让用户在笔记本里「导入」。
