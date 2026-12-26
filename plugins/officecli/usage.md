---
name: officecli
description: 用 officecli 读、改、检查 Word、Excel、PPT，并让用户在 Berth 里看到结果时读。
---

# 在 Berth 里和用户一起改 Office 文件

用户在 Berth 自带的查看器里看和选元素，你用 officecli 改。按下面的闭环工作。

## 1. 打开文件

```bash
berth open deck.pptx          # 在用户的 Berth 窗口里打开
```

查看器读的是磁盘上的文件：officecli 的常驻进程会把修改先留在内存里，改完一轮就
`officecli save <file>`，查看器随即重新加载。

## 2. 读用户指给你的元素

用户选中内容后发来的引用带元素路径。Word 和 PPT 的路径就是 officecli 路径，直接用；
Excel 要换写法：`/sheet[Summary]/cell[B2]` → `/Summary/B2`。

```bash
officecli get deck.pptx '/slide[1]/shape[@id=19]' --json
officecli set deck.pptx '/slide[1]/shape[@id=19]' --prop bold=true --prop color=FF0000
officecli set model.xlsx '/Sheet1/A1:C3' --prop bold=true      # 区域可整片 get/set
```

- 路径里的 `[@id=N]` 是稳定 id；`p[32]` 这类序号在增删后会变，改完结构后重新 `get`。
- 路径要加单引号（含 `[` `]` `@`）。

## 3. 改完自检

```bash
officecli view deck.pptx issues --json                 # 问题清单（JSON，带路径）；--type format|content|structure
officecli validate deck.pptx --json                    # OpenXML 校验
officecli view deck.pptx screenshot -o /tmp/deck.png --grid auto
```

截图后自己看一眼图片再交付；`--page 2-5` 只截部分页，`--range` 可只截一个元素或单元格区域。

## 4. 交付前

- 其他程序（Python、LibreOffice、上传）要读这个文件前，先 `officecli save <file>`
  或 `officecli close <file>`：officecli 的常驻进程会把修改先留在内存里，2–10 秒后
  才写盘。
- 不确定属性名或取值格式时先查 `officecli help <format> <element>`，不要猜。

## 场景技能

融资路演、学术论文、财务模型、数据看板、Morph 动画等，先加载对应的
`officecli-*` / `morph-ppt` 技能再动手。
