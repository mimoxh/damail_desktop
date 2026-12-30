# 搜索语法

以下示例中的 `damail` 表示 `node <skill_dir>/scripts/damail.mjs`。将整个查询作为一个 shell 参数传入，短语和带空格的文件夹名在查询内加双引号。

```sh
damail msg search 'from:member@corp.example after:7d has:attachment' --dedupe
damail msg search 'folder:"All Mail" subject:"meeting notes"' --include text
damail msg search -- '-newsletter'
```

| 条件 | 含义 |
|---|---|
| `from:`、`to:`、`subject:` | 匹配发件人名字或地址、收件人或抄送、主题 |
| `account:`、`folder:` | 按邮箱名称、地址、提供商或 id 筛选。文件夹可写路径、名称或 `inbox`、`sent`、`archive`、`drafts`、`junk`、`trash` |
| `is:unread`、`is:read`、`is:starred`、`is:answered` | 未读、已读、星标、已回复 |
| `has:attachment`、`-has:attachment` | 有或没有非内联附件 |
| `after:`、`before:` | 起点包含，终点不含。使用 `YYYY-MM-DD` 或 `today`、`yesterday`、`7d`、`2w`、`3m`、`1y`。相对日期按服务器本地零点计算 |
| `"exact phrase"`、`-keyword` | 匹配连续短语、排除关键词。多个普通关键词须同时命中 |
| `label:"Team mail"`、`-label:work` | 标签匹配任一已配置语言的名称，忽略大小写 |
| `category:work`、`priority:high`、`is:needs-reply`、`has:code` | 按已有 AI 分析筛选。分类键见 `damail api /api/v1/categories` |
| `is:risky`、`is:suspicious`、`is:dangerous`、`-is:risky` | 按当前安全检测结果筛选 |
| `-from:`、`-to:`、`-subject:`、`-account:`、`-folder:`、`-category:`、`-priority:` | 排除符合条件的邮件。没有发件人或 AI 分析结果的邮件会保留。`-after:X` 是 X 以前，`-before:X` 是 X 及以后 |

普通搜索覆盖已同步的文件夹，通常排除垃圾箱和垃圾邮件。可用 `folder:trash` 或 `folder:junk` 明确指定，`-folder:` 不改变这个默认范围。只搜验证码分类时会包含垃圾邮件。`--account <id>` 和 `--folder <id>` 接受数字 id，可用 `damail api /api/v1/accounts` 和 `damail api /api/v1/folders` 查找。

`--dedupe` 在过滤后按 Message-ID、发件地址和主题合并，`copies` 只列其余可见副本。需要每个文件夹的单独记录时省略此选项。`--include attachments,text` 读取缓存的附件元数据和纯文本。普通页最多 200 条，带正文时最多 50 条。游标续读时保留原有查询和选项。
