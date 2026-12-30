# REST 端点速查

以下 `damail` 表示 `node <skill_dir>/scripts/damail.mjs`。`api` 使用当前凭证，默认 GET，带 `-d` 时默认 POST。`-d @file.json` 读文件，`-d -` 读 stdin。路径含查询参数时给整个路径加引号。表中的路径均接在 `/api/v1` 后。

| 用途 | 方法与路径 | 参数与权限 |
|---|---|---|
| 邮箱、文件夹和统计 | GET `/accounts`、`/folders?account=<id>`、`/stats` | `read`。文件夹的 `localCount` 是本地邮件数，`totalCount` 是远端邮件数 |
| 分析看板和报告 | GET `/analytics?days=30`、`/reports?kind=daily`、`/reports/<id>` | 需要全部邮箱的读取权限。看板可选 7、30、90、365 天，报告可选 `daily` 或 `weekly` |
| 标签和分类 | GET `/labels`、`/categories` | `read`。取标签 id、分类 key 和本地化名称 |
| 修改标签 | PUT `/messages/<id>/labels`、POST `/threads/labels` | `organize`。正文含 `add` 或 `remove` 的标签 id 数组，会话接口另需 `threadIds` |
| 等回复、批量整理 | GET `/threads?view=waiting`、POST `/threads/batch`、POST `/threads/mark-read` | 后两者需 `organize`。批量操作传 `{threadIds,action}`，全部标读可用 `view/account/folder/q` 限定范围 |
| 通讯录 | GET `/contacts?page=1&pageSize=50&sort=recent` | 返回 `{total,items}`。加 `q` 可过滤，单独用 `q` 返回联想地址 |
| 订阅 | GET `/subscriptions?days=90&page=1` | 可按 `filter=ignored` 或 `unsubscribed` 筛选，支持 `sort=openRate` 等排序 |
| 退订 | POST `/messages/<id>/unsubscribe` | `send`，用户明确要求时加 `--yes`。可能直接联系发件方、排队发送邮件（返回 `status: sending`，真正发出后才算退订），或返回待打开的链接 |
| 自然语言搜索 | POST `/search/semantic` | `{q,limit?}`，需配置 AI，limit 最大 50 |
| 翻译、重新分析 | POST `/messages/<id>/translate`、POST `/messages/<id>/reanalyze` | 翻译可传 `{force:true}`。重新分析需 `organize`，返回 `{queued:true}` |
| 跟进提醒 | PUT / DELETE `/messages/<id>/follow-up` | `organize`。PUT 传 `{dueAt}` 或 `{done:true}`，DELETE 清除 |
| 规则和通知渠道 | GET / POST `/rules`，GET / PATCH / DELETE `/rules/<id>`，GET `/channels` | `automation`。用 POST `/rules/test` 加规则正文试运行，POST `/rules/reorder` 加 `{ids}` 调整顺序 |
| 全局忽略名单 | GET / POST `/ignored-senders`，DELETE `/ignored-senders/<pattern>` | 需 `automation` 和全部邮箱权限。POST 传 `{pattern}`，删除时 URL 编码地址或域名 |
| 草稿与待发 | GET `/drafts?status=pending`，GET / PATCH / DELETE `/drafts/<id>`，POST `/drafts/<id>/cancel` | 可查询、编辑、删除草稿或撤销待发。修改需 `draft` |
| 原始邮件 | GET `/messages/<id>/raw` | 输出原始字节，直接重定向为 `.eml` |

```sh
damail api '/api/v1/reports?kind=weekly&limit=1'
damail api /api/v1/rules/test -d @rule.json
damail api /api/v1/search/semantic -d '{"q":"Find messages about the next meeting"}'
damail api "/api/v1/messages/$id/raw" > message.eml
```
