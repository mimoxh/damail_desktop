---
title: CLI 与 Agent Skill
description: 用 DaMail CLI 登录、搜索与导出邮件、下载附件并提交草稿审批
---

DaMail Skill 自带调用 REST API 的命令行客户端，使用 Node.js 20 及以上版本。安装命令在 Agent 的工作目录执行。

```sh
npx skills add gopkg-dev/damail
```

已有 DaMail 仓库时，可直接查看 CLI 帮助。

```sh
node skills/damail/scripts/damail.mjs --help
```

## 登录

在「设置 → API Key」创建 Key，选择要授权的邮箱和权限。只需读信和提交草稿审批时，选 `read` 和 `draft` 即可。

在**你自己的终端**里从仓库目录运行下面的命令，按提示输入 Key，输入时不会回显。使用已安装的 Skill 时，将 `skills/damail` 换成其 `SKILL.md` 所在目录。请勿把 Key 发给 Agent。

```sh
damail() { node skills/damail/scripts/damail.mjs "$@"; } # PowerShell: function damail { node skills/damail/scripts/damail.mjs @args }
damail auth login --url https://mail.example.com
damail auth status
damail doctor
```

`auth status` 列出已保存的 profile、掩码前缀和当前凭证权限。`doctor` 还会列出账号异常、历史同步窗口、未同步的归档文件夹和可能重复计数的文件夹。旧服务端会通过 `/accounts` 验证 Key，CLI 会提示无法读取凭证权限。搜索去重和批量读取正文、附件元数据需要包含 `/api/v1/me` 和新搜索参数的服务端版本。

登录和后续命令均可用 `--profile work` 选择命名配置。凭证依次取自显式 `--profile`、成对提供的 `DAMAIL_URL` 和 `DAMAIL_API_KEY`、`DAMAIL_PROFILE`、名为 `default` 的配置。配置文件默认位于 `~/.config/damail/config.json`（Windows 为 `%APPDATA%\damail\config.json`；设置 `XDG_CONFIG_HOME` 时优先使用 `$XDG_CONFIG_HOME/damail/config.json`），POSIX 系统下文件权限为 `0600`。`auth logout --profile work` 可移除本地配置。

## 搜索与下载

```sh
damail msg search 'after:7d has:attachment' --dedupe --fields id,subject,copies
damail msg get "$id" --max-chars 0
damail thread get "$thread_id"
damail att pull -q 'after:7d has:attachment' --dedupe -o downloads
```

单页搜索返回 `{items,nextCursor}`，用 `--cursor` 续读。加 `--all` 后每行输出一封邮件的 JSON，默认最多 1000 条。若还有结果，stderr 会给出续读游标。`--max 0` 取全部结果，`--max-chars 0` 保留全部文本。正文默认最多 20000 个字符，被截短的结果带 `textClipped:true`。下面的命令把导出的邮件按每 45 封分片。

```sh
damail msg search --all --dedupe --include text --max 0 --max-chars 0 > mail.jsonl &&
  split -l 45 mail.jsonl mail-part-
```

搜索返回本地已缓存的正文。对 `truncated:true` 的邮件，用 `msg get` 读取完整内容。附件下载会自动补齐这类邮件，跳过内联资源，每个文件输出一行路径、大小和跳过状态。某封邮件或某个附件失败时，错误写到 stderr，其余照常下载，退出码为 1。过长的文件名会截短并保留扩展名。再次下载时，同名且大小一致的文件会跳过。

## 提交草稿

```sh
damail draft create --account "$account_id" --to reader@example.com \
  --subject '会议记录' --body-file notes.txt --attach agenda.pdf --submit
```

附件上传完成后，草稿进入「草稿与待发 → 待审批」。已有草稿可用 `draft attach` 补附件，再用 `draft submit` 送审。直接发送或退订需用户明确授权，并显式带 `--yes`。上传或送审失败时，已创建的草稿仍可编辑，错误里的 `draftId` 是它的 id。

其他接口可通过 `damail api` 调用，如 `damail api /api/v1/labels`。错误以单行 JSON 写到 stderr。退出码 2 表示用法或请求内容有误，3 表示认证或权限问题，4 表示资源或能力不存在，5 对应 HTTP 409、429、503，其余失败返回 1。接口与筛选条件见 [REST API](/zh/docs/rest-api/) 和[搜索语法](/zh/docs/search/)。
