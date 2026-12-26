---
title: Phishing detection (Beta)
description: Check senders, links and attachments, and flag suspicious or dangerous mail
---

DaMail checks incoming mail and marks likely phishing as **suspicious** or **dangerous**. By default it uses local rules only: no AI setup is needed, and no mail is sent to a third party.

:::caution
Detection can flag legitimate mail and can miss phishing, so mail without a warning is not guaranteed to be safe. For bills, passwords or account changes, open the official website yourself instead of following links in the email.
:::

## What changes for flagged mail

| | Suspicious | Dangerous |
|---|---|---|
| Message view | Orange notice with the reasons | Red warning with the reasons |
| Opening links | Asks first if the link itself is risky | Asks first for every web link |
| Remote images | Same as normal mail | Asks first |
| AI analysis | Unchanged | Hides codes and the original to-dos; no longer counts as high priority or needing a reply |
| Notifications | Sent as usual, with a warning added | Important and verification code notifications are not sent; new mail and inbox rule notifications carry a warning |

The confirmation shows the real address and why it looks risky, so you can check it before opening the link.

Flagged mail is listed under **Risky** in the sidebar (junk is left out). You can also search for it:

| Search | Finds |
|---|---|
| `is:risky` | Suspicious and dangerous mail |
| `is:suspicious` | Suspicious mail only |
| `is:dangerous` | Dangerous mail only |
| `-is:risky` | Everything except flagged mail |

DaMail never moves or deletes flagged mail on its own. Mail in Sent and Drafts is not checked.

## Check method

Choose one under **Security** in the top navigation:

| Method | Description |
|---|---|
| Rules (default) | Checks sender details, links and attachments locally |
| AI | The AI decides; mail it has not analyzed still uses the rules. The message body may try to talk the AI into calling it safe, so use Rules + AI when the stakes are high |
| Rules + AI | Uses both. An alert from the AI alone marks mail as suspicious at most, and the AI cannot lower a dangerous result from the rules |

The last two need [mail analysis](/docs/ai/analysis/) turned on. The AI check is part of the same analysis call and only adds a little output. Mail analyzed earlier has no AI verdict and keeps its rules result until you analyze it again.

## Fixing false alarms

Check the reasons in the notice, then pick a fix:

| Situation | Fix |
|---|---|
| One sender keeps getting flagged | Add the address or domain (subdomains included) under **Security → Trusted senders** |
| A brand uses an official domain DaMail doesn't know | Add the domain to that brand under **Security → Brand rules** |
| One kind of check doesn't suit you | Lower that signal's score under **Security → Check rules**, or set it to `0` to turn it off |

Mail from a trusted sender skips the check only when it passes SPF, DKIM or DMARC authentication, so nobody can abuse the list by forging the address.

## Check rules

Each matched signal has a score, and mail is flagged when the total reaches a threshold. The defaults are **30** for suspicious and **60** for dangerous.

| Type | What is checked |
|---|---|
| Sender | Name or subject impersonating a brand, lookalike sender domain, another address inside the display name, Reply-To switched to free webmail |
| Authentication | SPF, DKIM or DMARC failure |
| Links | Lookalike domains, raw IP addresses, `@` tricks, text that doesn't match the real address, shortened links, public hosting anyone can upload to |
| Attachments | Executables, double extensions, HTML files, Office files with macros |
| Weak signals | Urgent wording, first-time sender. These never flag mail on their own |

You can change both thresholds and every score. Leave a field empty to use the default.

**Brand rules** come with brands that are often impersonated. You can add your own bank or company with its keywords and official domains; mail that claims to be from the brand but comes from another domain then scores points.

After you save rules, brands or trusted senders, existing mail is checked again in the background.
