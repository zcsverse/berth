# 打卡与提醒（侧栏「待办」的「今天」）

用户个人的待办与每天打卡，不分项目，存在插件数据里（不是文件）。读写只走下面的脚本，侧栏读的是同一份。项目里要做的事不放这里，用任务（`berth guide`）。

```bash
berth tools call todos ui/api.js --input '{"action":"list"}'
```

| action | 参数 | 说明 |
|---|---|---|
| `list` | — | 返回 `today`、全部 `todos`、今天要做的 `todayItems`（打卡的带连续天数 `streak`）与以后到期的 `planned` |
| `add` | `title`，可选 `repeat`（`none` / `daily`）、`due`（`YYYY-MM-DD`） | 新建 |
| `toggle` | `id`，可选 `day` | 一次性的切换完成；每天打卡的切换当天（或 `day`）的打卡 |
| `update` | `id`，可选 `title` / `due` / `repeat` | 修改 |
| `remove` | `id` | 删除 |

一条待办：`{ id, title, repeat, due, done, log, created }`。`done` 是一次性待办完成的日期（没完成为 null），
`log` 是每天打卡的日期列表。

## 处理待办

用户在「今天」点「交给 Agent」发来一条提醒时：

1. 用 `list` 找到这条，确认要做什么；不清楚先问用户。
2. 做完用 `toggle` 勾掉；每天打卡的只在用户确认今天做了时才打卡，不替用户打卡。
3. 用户让你拆分时，用 `add` 加几条小待办，不改原来那条的标题。
