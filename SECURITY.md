# Security Policy

[简体中文](#安全政策)

## Supported versions

Only the [latest release](https://github.com/gopkg-dev/damail/releases/latest) receives security fixes. Fixes are not backported to older versions, so please upgrade before reporting if you can.

## Reporting a vulnerability

Please **do not** open a public issue, pull request or discussion for a security problem. Report it through [GitHub private vulnerability reporting](https://github.com/gopkg-dev/damail/security/advisories/new) instead. Only you and the maintainers can see the report.

It helps to include:

- the DaMail version (**Settings → About**) and how you deployed it
- steps to reproduce, or a proof of concept
- what an attacker could do, and what access they would need first

Please leave out real passwords, API keys, tokens and private mail. Test only on your own instance, never on someone else's.

## What to expect

DaMail is a small open-source project, so we can't promise fixed response times. We will reply as soon as we can, and then:

1. confirm whether we can reproduce the problem, and ask you if anything is unclear
2. prepare a fix privately and keep you posted in the report
3. publish a new release together with a [security advisory](https://github.com/gopkg-dev/damail/security/advisories), and credit you unless you prefer otherwise

Please keep the details private until the fixed version is out.

---

# 安全政策

## 支持的版本

只有[最新的正式版本](https://github.com/gopkg-dev/damail/releases/latest)会得到安全修复，不会为旧版本单独发布补丁。条件允许时，请先升级再报告。

## 报告漏洞

请**不要**在公开的 Issue、Pull Request 或讨论区里报告安全问题，请通过 [GitHub 私密漏洞报告](https://github.com/gopkg-dev/damail/security/advisories/new)提交，内容只有您和维护者能看到。

最好写明：

- DaMail 的版本（在「设置 → 关于」查看）和部署方式
- 复现步骤或验证代码
- 攻击者能做到什么，事先需要什么权限

请不要附上真实的密码、API Key、令牌或私人邮件。只在自己的实例上测试，不要测试别人的实例。

## 处理流程

DaMail 是一个小型开源项目，无法承诺固定的回复时间。我们会尽快回复，然后：

1. 确认能否复现，有不清楚的地方会向您询问
2. 私下准备修复，并在报告里同步进展
3. 发布新版本和[安全公告](https://github.com/gopkg-dev/damail/security/advisories)，并在公告里致谢（您不希望署名的话可以告诉我们）

修复版本发布之前，请不要公开漏洞细节。
