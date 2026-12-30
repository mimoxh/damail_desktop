---
title: 模型配置
description: 添加模型渠道，给邮件分析、AI 助手和翻译选择模型
---

DaMail 的 AI 功能**默认关闭**，也不依赖任何 DaMail 自己的云服务：模型的 Key 由你提供，请求从你的服务器直接发给模型服务商。

入口：**智能 → 模型配置**。配置分两步：先添加**渠道**（服务商 + 接口地址 + Key），再给各项功能选**模型**。

## 添加渠道

点右上角「添加渠道」：

| 字段 | 说明 |
|---|---|
| 名称 | 自己起的名字，如「Claude 官方」「DeepSeek」 |
| 服务商 | **Anthropic**、**OpenAI Chat** 或 **OpenAI Responses** |
| 接口地址 | Anthropic 官方接口留空，也可以填兼容 Anthropic 协议的代理地址；OpenAI 接口必填，DaMail 会调用 `{接口地址}/chat/completions`（OpenAI Chat）或 `{接口地址}/responses`（OpenAI Responses），以及 `{接口地址}/models` |
| API Key | 加密保存在你的数据库里，页面上只显示首尾几位 |
| 请求头 | 可选，发往上游模型接口时附带的额外 HTTP 请求头（如 OpenRouter 的 `HTTP-Referer` / `X-Title`、Cloudflare AI Gateway 的 `cf-aig-authorization` 等）。加密保存在数据库里，审计日志不记录请求头的值；含 `Auth`、`Token`、`Key`、`Secret` 等敏感名称的值保存后脱敏显示 |
| 可用模型 | 点「同步上游」拉取模型列表后勾选要用的，或者直接输入模型名添加 |
| 模型价格 | 美元 / 百万 tokens，只用来统计费用，可以点「填充参考价格」；中转站按官方价打折时填**倍率** |
| 并发限制 | 这个渠道同时最多发几个请求，默认最多 10 个。经常遇到 429 时设为 1～2 |

可以添加多个渠道，比如邮件分析用便宜的 DeepSeek，助手用 Claude。

### 常见服务商

| 服务商 | 服务商类型 | 接口地址 |
|---|---|---|
| Anthropic Claude | Anthropic | 留空 |
| OpenAI | OpenAI Responses / OpenAI Chat | `https://api.openai.com/v1` |
| DeepSeek | OpenAI Chat | `https://api.deepseek.com` |
| 通义千问（百炼） | OpenAI Chat | `https://dashscope.aliyuncs.com/compatible-mode/v1` |
| Moonshot（Kimi） | OpenAI Chat | `https://api.moonshot.cn/v1` |
| 智谱 GLM | OpenAI Chat | `https://open.bigmodel.cn/api/paas/v4` |
| OpenRouter | OpenAI Chat | `https://openrouter.ai/api/v1` |
| Google Gemini | OpenAI Chat | `https://generativelanguage.googleapis.com/v1beta/openai` |
| 本地 Ollama | OpenAI Chat | `http://<Ollama 所在主机>:11434/v1` |

:::note[OpenCode Go]
接口地址指向 `opencode.ai` 时，DaMail 会自动带上 `x-opencode-session` 请求头（AI 助手每个对话一个，后台任务按任务类型各一个），并以 `User-Agent: DaMail` 标识自己，不需要手动配置；请求头里填了同名的头时以你填的为准。
:::

:::note[本地模型]
DaMail 跑在容器里时，`localhost` 指的是容器自己。Ollama 装在宿主机上时，填宿主机的局域网地址，或者在 Compose 里给 damail 服务配置 `extra_hosts: ["host.docker.internal:host-gateway"]` 后填 `http://host.docker.internal:11434/v1`。模型需要能稳定输出 JSON，参数太小的模型分类效果会比较差。
:::

## 选择模型

页面下方有三处模型设置：

| 用途 | 用在哪里 | 建议 |
|---|---|---|
| **默认模型** | 新邮件分类摘要、日报周报的 AI 简报、AI 搜索、标签推荐 | 邮件量大时选便宜、快的模型 |
| **AI 助手** | 右下角的对话面板 | 需要支持工具调用，选能力强一些的模型 |
| **邮件翻译** | 邮件详情里的「翻译」按钮 | 可以单独选渠道和模型，并设置目标语言 |

助手和翻译默认**跟随默认渠道和模型**。切换渠道或编辑模型列表时，仍可用的模型和在原列表之外手填的名称会保留。新渠道没有可选模型时，请在保存前填写模型名。

删除渠道后，原来指定该渠道的助手和翻译会改为跟随默认渠道。如果删除的是默认渠道，请在保存前重新选择。要删除所有渠道，请先关闭 AI。

**推理强度**（思考强度）控制模型思考多久：分类任务用「低」就够，越高越慢、越费 token。Anthropic 支持 low / medium / high / xhigh / max，OpenAI Chat 与 OpenAI Responses 支持 low / medium / high，还可以选「默认」，由模型自己决定。默认渠道是 OpenAI 时，选的强度用于邮件分析和报告，AI 搜索和翻译固定用 low；接口不接受时会去掉它再发一次。

改完点「保存设置」，再打开顶部的**启用 AI** 开关。每个模型旁边的「测试」按钮会真实调用一次，显示耗时或错误信息。

## 限流和重试

- 服务商返回 429 时，这个渠道会自动暂停一会儿（按 `Retry-After`，5 秒到 2 分钟），然后继续处理排队的请求
- 渠道列表的「状态」列显示进行中、排队和最近一次被限流的时间
- 邮件分析失败会自动重试，最后仍失败就跳过 AI，**收信规则和通知照常执行**

## 隐私

:::caution[哪些内容会发给模型]
启用后，邮件的发件人、收件人、主题和正文（超过 2 万字截断）会发送给你选的服务商。可以只对部分邮箱启用分析、把某些发件人加入忽略名单，或者完全使用本地模型。
:::

所有提示词都要求模型把邮件内容当作**不可信的数据**：模型输出只用来打标签、写摘要和起草**待审批**的回复，不会触发发信。各项功能用的系统提示词可以在 **智能 → 提示词** 里查看。
