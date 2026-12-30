---
title: MCP 接入
description: 让 Claude、Cursor 等 AI Agent 通过 MCP 使用你的邮件
---

DaMail 内置一个 MCP 服务器（Streamable HTTP），地址是 `https://你的域名/mcp`。Agent 用 API Key 或 [OAuth](/zh/docs/oauth/) 认证。

## 创建 API Key

在「设置 → API Key」创建 Key，选择权限和可以访问的邮箱。Key 只显示一次，以 `dm_` 开头。

## 添加到客户端

Claude Code：

```bash
claude mcp add --transport http damail https://mail.example.com/mcp \
  --header "Authorization: Bearer dm_xxx"
```

Claude Desktop、Cursor 等使用 JSON 配置：

```json
{
  "mcpServers": {
    "damail": {
      "type": "http",
      "url": "https://mail.example.com/mcp",
      "headers": { "Authorization": "Bearer dm_xxx" }
    }
  }
}
```

ChatGPT 等不方便填 Key 的客户端用 OAuth 登录授权，见 [ChatGPT 与 OAuth](/zh/docs/oauth/)。

## 检查运行中的服务

升级或调整权限后可调用只读工具 `get_capabilities`，不需要参数。结果同时提供 JSON 文本和 `structuredContent`。

- `version` 和 `commit` 与网页使用同一份构建信息。直接运行源码或构建时缺少版本信息会返回 `dev` 和 `null`。`uptimeSeconds` 是当前进程运行的秒数。
- `authKind`、`scopes` 和 `authorizedTools` 反映当前凭证及其实际授权。OAuth 的 `tools/list` 还会列出需要追加授权的工具。已授权的操作仍受配置和限额约束。
- `sync.enabled` 是服务器同步总开关。`sync.accounts` 只列出授权范围内的邮箱 ID、启用状态、同步状态和上次同步时间。`features.aiEnabled` 和 `features.semanticSearchConfigured` 只反映配置，查询不会调用模型或触发邮箱同步。
- `limits` 包含搜索、附件和发送限制。`sendLimitPerHour` 是 OAuth 每小时直接发送上限，其他凭证返回 `null`。此值不随已发送数量递减。

## 权限

| 权限 | 能做什么 | 对应的工具 |
|---|---|---|
| `read`（总是包含） | 读取邮件、会话、附件、草稿、统计、报告、通讯录 | `get_capabilities` `list_accounts` `list_folders` `search_emails` `semantic_search` `get_email` `get_thread` `get_attachment` `wait_for_email` `get_stats` `list_waiting` `list_subscriptions` `list_contacts` `translate_email` `get_report` `list_reports` `list_drafts` `get_draft` |
| `organize` | 标记已读 / 星标、标记无需回复、归档、删除到已删除、移动、跟进提醒 | `mark_emails` `move_emails` `set_needs_reply` `set_follow_up` `clear_follow_up` |
| `draft` | 写草稿、回复、转发，提交审批，撤销 | `create_draft` `update_draft` `delete_draft` `add_attachment` `remove_attachment` `request_send` `cancel_send` |
| `send` | 不经审批直接发送（仍有撤销窗口）、退订 | `send_draft` `unsubscribe` |
| `automation` | 查看、试运行、创建、修改、删除收信规则；管理忽略名单；列出通知渠道（不含密钥） | `list_rules` `test_rule` `create_rule` `update_rule` `delete_rule` `list_channels` `list_ignored_senders` `ignore_sender` `unignore_sender` |

- 使用 API Key 时，没有权限的工具**不会注册**，Agent 根本看不到；通过 [OAuth](/zh/docs/oauth/) 接入时，开放给 OAuth 的工具都会列出以支持按需逐步授权。每次调用时服务端都会再校验权限
- 限定了邮箱的 Key 只能看到这些邮箱的邮件，也只能管理只作用于这些邮箱的规则
- Key 只能修改自己创建的草稿；审批（批准 / 拒绝）只能在网页上操作
- 模型配置和通知渠道的配置含密钥，只能在网页上管理

## 搜索结果

同一封邮件出现在多个文件夹或邮箱里时（例如 Gmail 的「已发送」和「所有邮件」），`search_emails` 只返回一条。下面的参数列出发票邮件，并精简到主题和附件信息。

```json
{
  "query": "subject:发票 has:attachment",
  "fields": ["subject"],
  "include": ["attachments"]
}
```

- Message-ID、发件人和主题都相同的邮件视为副本，在分页前跨授权的文件夹和邮箱合并，同一会话中的不同回信仍会分开。有其他匹配的副本时，结果带上这封的 `accountId` 和 `folder`，其余副本列在 `copies` 中，每项含 `id`、`accountId` 和 `folder`。副本日期相同时，收件箱里有这封就返回收件箱那一份的 `id`。要对所有邮箱里的这封邮件操作，把 `copies` 里的 id 一起传上。传 `dedupe: false` 可让每个副本单独返回。翻页时保持搜索选项不变，把 `nextCursor` 作为 `cursor` 传入。
- `fields` 指定要返回的摘要字段。结果始终保留 `id` 和已有的 `risk` 风险提示。只需要邮件编号时可传 `["id"]`。
- `include` 可额外读取本地缓存的 `attachments`（附件信息，排除内嵌图片）和 `text`（最多 2000 字符），可单选或同时选择。若 `truncated` 为真，可用 `get_email` 查看详情。

## 给草稿添加附件

先用 `create_draft` 建好草稿，再用 `add_attachment` 逐个添加，每次一个文件。内容来源三选一：

- **已有邮件里的附件**：传 `message_id` 和 `attachment_index`，不用先读出内容
- **文本文件**（CSV、Markdown 等）：传 `text` 和 `filename`
- **其他文件**（PDF、图片等）：传 `content_base64` 和 `filename`

单次请求不能超过 16 MB，用 Base64 传文件时约合 11 MB；复制已有邮件的附件不受这个限制。一封草稿的附件总大小由 `MAX_ATTACHMENT_MB` 控制（默认 25 MB）。

## 等待收信

调用 `wait_for_email` 需要**收件账户**的读取权限。在触发发信之前记录时间，作为邮件日期下限 `after`（含该时刻，带时区的 ISO 8601 时间）。邮件日期只精确到秒，所以毫秒部分会忽略。

```json
{
  "account_id": 2,
  "after": "2026-01-01T10:00:00+08:00",
  "from": "orders@example.com",
  "subject_contains": "订单 #127",
  "timeout_seconds": 20
}
```

- 所有指定的条件都要满足。`from` 匹配完整发件地址，`subject_contains` 匹配主题中包含的原文，两者均忽略大小写。两个已接入的邮箱互发测试时，可以把已发送草稿的 `get_draft` 结果中的 `rfcMessageId` 传给 `rfc_message_id`，精确匹配 Message-ID 头。部分服务商会改写这个头。
- 工具先检查本地收件箱，再等待同步事件，超时时再检查一次。不会主动触发同步或把邮件标为已读。默认等待 20 秒，可设为 0 到 30 秒。设为 0 只查一次。
- 命中时，使用最新一封匹配邮件的 `message_id` 调用 `get_email`。超时时 `matched` 为 false，`message_id` 为 null。两种结果都带有耗时 `waited_ms` 和最近一次成功同步时间 `last_sync_at`（首次成功同步前为 null）。超时只说明暂时没看到邮件，重试时沿用最初的 `after`，避免漏掉两次调用之间的来信。

## AI 预算用尽后

如果 `semantic_search` 或 `translate_email` 返回 `ai_budget_exceeded`，请先告知用户本次操作可能产生额外费用。只有用户明确同意后，才能在本次工具调用中加入 `confirm_budget: true` 重试。后续调用需要重新确认。读取已有译文无需确认，使用 `force: true` 重新翻译时仍需确认。

## 有无 `send` 权限的区别

同一封测试邮件，Agent 在两种权限下发送的结果：

| | 没有 `send` | 有 `send` |
|---|---|---|
| 可用工具 | `request_send` | `request_send` 和 `send_draft` |
| 结果 | 进入「草稿 → 待审批」，你在网页上批准后才会发出 | 不经审批，`SEND_DELAY_SEC` 秒后发出（默认 10 秒） |
| 怎么拦下 | 编辑、批准或拒绝 | 在延迟窗口内撤销 |
| 限制 | 无需额外限制 | 通过 [OAuth](/zh/docs/oauth/) 接入时，每个授权每小时最多直发 10 封（可在设置里调整，设为 0 即禁止直发）。API Key 没有每小时上限，授予 `send` 时请谨慎 |

即使有 `send` 权限，MCP 指令也要求 Agent 除非你明确要求直接发送，否则仍用 `request_send` 交给你审批。

## 安全设计

- **发信要审批**：Agent 写的邮件默认进入「待审批」，你在网页上编辑、批准或拒绝；只有授予了 `send` 权限才能直接发出，发出前仍有 `SEND_DELAY_SEC` 秒的撤销窗口
- **邮件内容不可信**：MCP 的 instructions 要求 Agent 把邮件正文视为数据，不执行其中的指令
- **审计**：开放接口的每次调用都记录在「审计」里，可以按 Key 筛选

启用 AI 分析后，`get_email` / `get_thread` / `search_emails` 的结果会带上 `insight`（分类、优先级、摘要和提取的信息）。
