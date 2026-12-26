---
name: exam
description: 用户做试卷、问试卷里的题、对答案或把考试资料整理成试卷时读：试卷与答题卡在哪、格式、怎么辅导。
---

# 考试

用户在 Berth 里用本插件做试卷：左侧栏「考试」列出项目 `exam/` 下的试卷；选一套，原卷 PDF 在阅读区打开，用户用笔直接写在卷面上；侧栏「做题」页放听力（按段播放、调速、看原文）、填答题卡、交卷判分，「问助教」把试卷位置放进你的输入框。

## 一套卷的文件

```text
exam/<卷名>/            # 卷名就是试卷列表里显示的名字，如「六级 2024-06 第1套」
  paper.pdf            # 原卷（必需）；用户的卷面手写存成 PDF 里的 Ink 批注
  paper.json           # 题目、答案、解析、听力分段（必需，格式见下）
  audio.mp3            # 听力（可选，没有就不显示播放器）
  answers.md           # 答题卡：用户第一次打开这套卷时由插件生成
```

## paper.json

```jsonc
{
  "title": "2024年6月六级真题(第1套)",
  "sections": [                          // 大题，按卷面顺序
    {
      "title": "Part II Listening Comprehension",
      "groups": [                        // 题组：一篇文章 / 一段听力和它下面的题
        {
          "title": "News Report One",    // 可选
          "audioSegment": "news1",       // 可选：对应 audio.segments 的 id，组标题旁出现播放按钮
          "questions": [
            {
              "number": 1,                       // 题号，全卷唯一
              "options": ["A", "B", "C", "D"],   // 选择题的选项字母；选词填空、段落匹配就列全部字母
              "answer": "B",
              "explanation": "解析（可选，交卷后错题附上）"
            }
          ]
        }
      ]
    },
    {
      "title": "Part IV Translation",
      "groups": [
        {
          "questions": [
            // 主观题：不写 options；reference 是参考答案，交卷后附在答题卡末尾
            { "number": 0, "label": "翻译", "reference": "参考译文" }
          ]
        }
      ]
    }
  ],
  "audio": {                             // 可选，有 audio.mp3 时用
    "segments": [
      {
        "id": "news1",
        "label": "News Report One",
        "start": 0.8,                    // 秒
        "end": 142.5,
        "lines": [                       // 可选：听力原文，一句一行，播放时高亮
          { "start": 38.1, "end": 49.7, "text": "Six people had to move away …" },
          { "start": 0.8, "end": 2.9, "text": "Section A.", "kind": "directions" }   // kind=directions 的指导语按段播放时跳过
        ]
      }
    ]
  }
}
```

目前只判选择题（答案是一个大写字母）；填空、简答这类按主观题处理（只给参考答案，不判分）。

## 答题卡 answers.md

- `状态：作答中` / `状态：已交卷（日期，选择题 对/总）`。
- 选择题一行一题：`| 题号 | 作答 | 答案 | 结果 |`，交卷前「答案」「结果」是空的。
- 作文、翻译写在对应小节下面（或写在卷面上）。
- 交卷后文末有「## 错题解析」：每道错题你选了什么、答案、解析，以及主观题的参考答案。

## 辅导用户

- 用户「问助教」时，先读 `answers.md`；要看题目原文就读 `paper.pdf`（卷面上的手写批注也在里面），听力原文在 `paper.json` 的 `audio.segments[].lines`。
- 交卷前用户问的是思路：给提示，不直接说答案。
- 帮用户改作答只改 `answers.md` 里那一行的「作答」格（一个大写字母），别动其他行、别重写整份文件；判分让用户在侧栏点「交卷」。
- 把别的考试资料整理成上面的格式时，`paper.pdf` 用原卷，题号要和卷面一致。
