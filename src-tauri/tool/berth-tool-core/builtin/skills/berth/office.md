# Word / PPT / Excel

改已有文件推荐用下面的工具：只动点名的地方，其余格式不变；用 Python 或直接改 XML 容易丢格式。只读、批量计算、从头做复杂排版，用你顺手的办法就行。

| 要做的事 | 用 |
|---|---|
| 读内容（含公式、批注、修订、备注、隐藏的表和页、流程图连线） | `berth_list` 带 `path`，读它给的文字版 |
| 新建；改字、改格式；表格填值加行；Excel 单元格；PPT 加页删页 | `berth_office` |
| 改图表、批注、修订、动画、合并单元格、复杂排版 | `officecli`，先看 `officecli --help`；改完马上 `officecli close <文件>`，否则别处读到的是旧内容 |

`set_text` 传整段的新文字：没变的字保留原来的加粗、颜色、图片、批注，新字跟着它替换掉的字的格式。整段重写时用段首的格式。单元格和 PPT 文本框一行对应一段，各段级别不变，多出来的行照上一段；行首不要自己写项目符号。

## `berth_office`

1. 拿路径：文字版每行开头就是（Excel 是段名加格号，PPT 图形 `#7` 是所在页的 `shape[@id=7]`），也可以用 `action: "inspect"`。不要猜。`inspect` 的 `truncated` 为真时调大 `maxItems`（最多 2000）、`maxBytes`（最多 262144）。
2. 文字版里的编号、`#`、`[…]` 标记和 `(spans …)` 不是原文，不要写进 `text`。拿不准就 `action: "read"` 加 `targetPath` 看原文。
3. 这一轮的改动合成一次 `action: "edit"`，全部放进 `ops`。按顺序执行，有一条失败就全部不生效。
4. 结果里有 `warnings` 就是盖掉了公式、碰到了批注或修订：看是否本意，并告诉用户。
5. 改完再 `read` 或 `inspect` 一次，确认和要求一致后再告诉用户。

路径：Word `/body/p[1]`、`/body/tbl[1]/tr[2]/tc[1]`；PPT `/slide[1]/shape[@id=2]`；Excel `/sheet[Sheet1]/cell[B3]`。

`ops` 的写法（带 ? 的可省）：

```
{"op":"set_text","path":"/body/tbl[1]/tr[4]/tc[2]","text":"1350"}          通用；format? 见下
{"op":"set_format","path":"/body/p[2]","format":{"bold":true}}              通用
{"op":"insert_paragraph","afterPath?":"/body/p[2]","text":"…","heading?":2}  Word
{"op":"insert_table_row","tablePath":"/body/tbl[1]","afterRow?":3,"cells":["华北","150"]}  Word，插在第 3 行后面；不写 afterRow 加在最后
{"op":"delete_node","path":"/body/tbl[1]/tr[4]"}                           Word
{"op":"add_slide","afterSlide?":3,"title?":"…","body?":"第一条\n第二条"}      PPT，body 是一段文字，换行分条
{"op":"delete_slide","slide":4}                                            PPT
{"op":"set_cell","path":"/sheet[Sheet1]/cell[B3]","value":"=SUM(B1:B2)"}     Excel，value 也可以是数字、布尔、文字
```

`format`：`{"bold","italic","fontSizePt","color":"#RRGGBB","align":"left|center|right|justify"}`，只写要改的。

新建用 `action: "create"` 加 `spec`：

- Word：`{"format":"docx","title?":"…","blocks":[{"type":"heading","level":1,"text":"…"},{"type":"paragraph","text":"…"},{"type":"table","rows":[["表头","数值"],["收入","100"]]}]}`
- PPT：`{"format":"pptx","slides":[{"title":"…","body":["要点"]}]}`
- Excel：`{"format":"xlsx","sheets":[{"name":"Sheet1","rows":[["表头",1,"=B1*2"]]}]}`

## 注意

- 前面的 op 会改变后面的序号：先改内容，再插入，最后从后往前删。
- `format` 作用于整段或整个文本框，不能只改其中几个字；用不上就不传。
- 字段名写错会报错，整批不生效。
- Excel 数值传数字、计算传公式，不要写成文字；百分比传小数（15% 是 0.15），日期传天数（文字版开头有对照）。格子原来的显示格式会保留。
- 改了 Excel 的数，依赖它的公式要等 Excel 打开才重算，在那之前读到的还是旧结果：要告诉用户合计时自己按公式算。LibreOffice 可能一直显示旧结果，要用户手动重算。
- `.doc` / `.ppt` / `.xls` 能读，改不了，请用户先另存为新格式。
