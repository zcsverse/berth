---
name: translate
description: 翻译文字、检查外语语法、查看或收藏用户的单词与句子（复习本）时读。
---

# 翻译与语言学习

用户在 Berth 里划词翻译，把单词和句子收进侧栏的复习本。你用下面的命令做同样的事，输出都是 JSON。

| 要做什么 | 命令 |
|---|---|
| 翻译 | `berth tools call translate scripts/translate.js --input '{"text":"hello","targetLang":"zh-CN","includeActions":false}'` |
| 检查语法 | `berth tools call translate scripts/grammar.js --input '{"text":"He go home."}'` |
| 列出复习本 | `berth tools call translate scripts/notebook.js --input '{"action":"list"}'` |
| 收藏 | `berth tools call translate scripts/notebook.js --input '{"action":"save","text":"ephemeral","translation":"短暂的","note":"可选"}'` |
| 修改 | `berth tools call translate scripts/notebook.js --input '{"action":"update","id":"<id>","note":"新备注"}'` |
| 切换「已掌握」 | `berth tools call translate scripts/notebook.js --input '{"action":"toggleMastered","id":"<id>"}'` |
| 删除 | `berth tools call translate scripts/notebook.js --input '{"action":"remove","id":"<id>"}'` |

- 翻译与语法检查会把原文发给用户在设置里选的在线服务；没选时用免费的公共服务。含密钥或隐私的内容不要发。
- `targetLang` 不写就用用户设置的目标语言。翻译结果在 `text`；语法结果在 `corrected` 与 `issues`。
- `save` 遇到已收藏的同一原文会更新那一条，不会重复；`update` 可改 `text`、`translation`、`note`、`kind`
  （`word` / `sentence`）、`lang`、`mastered`，只写要改的。
- 复习本是用户的资料：用户要求时才收藏、修改或删除。
