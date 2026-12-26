---
title: CLI and Agent Skill
description: Connect the DaMail CLI, search and export mail, download attachments and submit drafts for approval
---

The DaMail skill includes a command-line client for the REST API. It runs with Node.js 20 or later. Run the installer in the directory where you use your agent.

```sh
npx skills add gopkg-dev/damail
```

The same client runs directly from a DaMail checkout.

```sh
node skills/damail/scripts/damail.mjs --help
```

## Sign in

Create a key in **Settings → API keys**. Choose the mailboxes and permissions it needs. For an agent that reads mail and submits drafts for review, select `read` and `draft`.

In **your own terminal**, run the following from the checkout and enter the key at the hidden prompt. For an installed skill, replace `skills/damail` with the directory containing its `SKILL.md`. Keep the key out of the conversation with your agent.

```sh
damail() { node skills/damail/scripts/damail.mjs "$@"; } # PowerShell: function damail { node skills/damail/scripts/damail.mjs @args }
damail auth login --url https://mail.example.com
damail auth status
damail doctor
```

`auth status` shows saved profiles with masked keys and the active credential’s permissions. `doctor` also lists sync errors, history windows, unsynced archives and folders whose counts may include copies. Older servers can verify a key through `/accounts`. The CLI returns a warning when credential details are unavailable. Deduplicated search and bulk body or attachment metadata require a server version that includes `/api/v1/me` and the new search parameters.

Use `--profile work` at login and on later commands to select a named profile. Credential precedence is explicit `--profile`, the pair `DAMAIL_URL` and `DAMAIL_API_KEY`, `DAMAIL_PROFILE`, then the `default` profile. The CLI stores profiles in `~/.config/damail/config.json` (`%APPDATA%\damail\config.json` on Windows, or `$XDG_CONFIG_HOME/damail/config.json` when set), with file mode `0600` on POSIX systems. Use `auth logout --profile work` to remove a local profile.

## Search and download

```sh
damail msg search 'after:7d has:attachment' --dedupe --fields id,subject,copies
damail msg get "$id" --max-chars 0
damail thread get "$thread_id"
damail att pull -q 'after:7d has:attachment' --dedupe -o downloads
```

A single search returns `{items,nextCursor}`. Use `--cursor` to continue. With `--all`, each message is one line of JSON. The default maximum is 1000 results. If more are available, stderr gives the cursor to resume from. Use `--max 0` for all results and `--max-chars 0` for full text. Text is limited to 20000 characters by default, and a shortened result carries `textClipped:true`. The following example splits the export into files of 45 messages each.

```sh
damail msg search --all --dedupe --include text --max 0 --max-chars 0 > mail.jsonl &&
  split -l 45 mail.jsonl mail-part-
```

Search reads the locally cached preview. For a row with `truncated:true`, use `msg get` to retrieve the complete message. Attachment downloads do this automatically, skip inline resources, and report one line per file with its path, size and skip status. If a message or file fails, the error goes to stderr, the remaining files still download and the exit code is 1. Long filenames are shortened, keeping the extension. Running the command again skips files of the expected size.

## Submit a draft

```sh
damail draft create --account "$account_id" --to reader@example.com \
  --subject 'Meeting notes' --body-file notes.txt --attach agenda.pdf --submit
```

The draft appears in **Drafts → Awaiting approval** after the attachments have uploaded. For an existing draft, use `draft attach` and `draft submit`. Direct sending and unsubscribe requests require the user’s explicit instruction and `--yes`. If an upload or submission fails, the draft remains editable and the error includes its `draftId`.

Use `damail api /api/v1/labels` for other endpoints. JSON errors go to stderr. Exit codes are 2 for usage or invalid payloads, 3 for authentication or permission errors, 4 for missing resources or capabilities, 5 for HTTP 409/429/503, and 1 for other failures. Details are in the [REST API](/docs/rest-api/) and [search syntax](/docs/search/) references.
