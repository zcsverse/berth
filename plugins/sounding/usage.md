---
name: sounding
description: 用一组问题批量分析一个 Agent 会话（打分、分类、找问题、逐条判断）时读；只想读会话内容用 berth_sessions。
---

# 会话分析（Sounding）

## 先看有什么

```bash
berth project . session ls --json                                               # 会话 id 与 agent
berth tools call sounding ui/api.js --input '{"action":"state","limit":20}'      # 服务商、用户的问题、已有结果
```

`results` 以会话 id 为键，是之前分析过的结果，够用就不要重跑。

## 跑用户在侧栏里写好的问题

```bash
berth tools call sounding ui/api.js --input '{"action":"scan","sessionId":"<会话 id>","agent":"<agent>"}'
```

结果会存下来，用户在侧栏「会话分析」里看得到；同一会话的旧结果会被覆盖。

## 跑你自己的问题

直接用命令行，不影响用户的问题和结果。问题写进临时文件 `questions.json`：

```json
{
  "questions": [
    { "id": "errors", "type": "grep", "patterns": ["error", "failed"], "regex": false },
    {
      "id": "stuck",
      "type": "llm",
      "question": "Agent 卡在哪一步？",
      "answer": { "fields": [{ "name": "step", "type": "string", "description": "哪一步" }], "multiple": true }
    }
  ]
}
```

```bash
# 只有 grep 问题：不用模型
sounding scan <会话 id> --project . --agent <agent> --config questions.json
# 有 llm 问题：服务商 id 与模型取自 state 的 providers
berth provider run <服务商 id> -- sounding scan <会话 id> --project . --agent <agent> --config questions.json --model openai-api/openai/<模型>
```

- `llm` 问题会把会话内容发给所选服务商并产生费用，先让用户确认服务商。
- 不要用 `saveConfig`：它会整份覆盖用户写好的问题。
- 提示没有安装 sounding 时，请用户在 设置 → 工具 里安装。
