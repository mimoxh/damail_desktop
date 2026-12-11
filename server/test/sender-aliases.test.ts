/**
 * 发件别名（#24）集成测试：账户别名配置校验、草稿/回复默认匹配、发件人权限校验、
 * 删除别名后的草稿编辑与发送拦截、版本号递增、senderOf/buildMail 统一口径、
 * pipeline/followups 自有地址识别，以及 MCP 工具支持。
 */
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { eq } from 'drizzle-orm';
import { Browser, callTool, obtainTokens, PASSWORD, setup, type Env } from './helpers.js';

let env: Env;
let workFolderId: number;
let nextUid = 100;

before(async () => {
  env = await setup();
  const folder = await env.db.query.folders.findFirst({
    where: (f, { eq: eqFn }) => eqFn(f.accountId, env.accounts.work.id),
  });
  assert.ok(folder);
  workFolderId = folder.id;
});

after(async () => {
  await env?.close();
});

const toolText = (r: Awaited<ReturnType<typeof callTool>>) => r.json.result?.content?.[0]?.text ?? '';

async function sessionBrowser(user = 'alice') {
  const b = new Browser(env.base);
  const res = await b.request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: user, password: PASSWORD }),
  });
  assert.equal(res.status, 200);
  return b;
}

const webReq = (method: 'POST' | 'PATCH' | 'PUT', body: unknown) => ({
  method,
  headers: { 'content-type': 'application/json', origin: env.base, 'x-damail': '1' },
  body: JSON.stringify(body),
});

async function insertMessage(opts: {
  fromAddress: string;
  fromName?: string;
  to?: Array<{ name?: string; address: string }>;
  cc?: Array<{ name?: string; address: string }>;
  subject?: string;
  snippet?: string;
  date?: Date;
}) {
  const uid = ++nextUid;
  const [msg] = await env.db
    .insert(env.schema.messages)
    .values({
      accountId: env.accounts.work.id,
      folderId: workFolderId,
      uid,
      threadId: `t-alias-${uid}`,
      messageId: `<alias-${uid}@local.test>`,
      subject: opts.subject ?? `Topic ${uid}`,
      snippet: opts.snippet ?? 'Hello',
      fromAddress: opts.fromAddress,
      fromName: opts.fromName ?? null,
      to: opts.to ?? [],
      cc: opts.cc ?? [],
      textBody: opts.snippet ?? 'Hello',
      date: opts.date ?? new Date(),
    })
    .returning();
  return msg!;
}

describe('账户发件别名 CRUD 与校验', () => {
  test('保存、规范化并透出到 admin / v1 / MCP，且部分 PATCH 不会清空别名', async () => {
    const web = await sessionBrowser();
    const res = await web.request(
      `/api/admin/accounts/${env.accounts.work.id}`,
      webReq('PATCH', {
        displayName: 'Work Primary',
        aliases: [
          { email: ' Sales@Company.Test ', name: ' Sales Team ' },
          { email: 'SUPPORT@company.test', name: '   ' },
        ],
      }),
    );
    assert.equal(res.status, 200);
    const updated = (await res.json()) as { aliases: Array<{ email: string; name?: string }> };
    assert.deepEqual(updated.aliases, [
      { email: 'sales@company.test', name: 'Sales Team' },
      { email: 'support@company.test' },
    ]);

    // 不带 aliases 的 PATCH 必须保持原别名不变
    const keepRes = await web.request(`/api/admin/accounts/${env.accounts.work.id}`, webReq('PATCH', { name: '工作邮箱' }));
    assert.equal(keepRes.status, 200);
    const kept = (await keepRes.json()) as { aliases: Array<{ email: string; name?: string }> };
    assert.deepEqual(kept.aliases, updated.aliases);

    // /api/v1/accounts 包含 aliases 和 displayName
    const v1Res = await web.request('/api/v1/accounts');
    assert.equal(v1Res.status, 200);
    const v1List = (await v1Res.json()) as Array<{ id: number; displayName?: string | null; aliases: Array<{ email: string; name?: string }> }>;
    const workV1 = v1List.find((a) => a.id === env.accounts.work.id);
    assert.deepEqual(workV1?.aliases, updated.aliases);
    assert.equal(workV1?.displayName, 'Work Primary');

    // MCP list_accounts 返回有别名的账户的 aliases，无别名的省略 aliases 字段
    const tok = await obtainTokens(env, { scope: 'mail:read' });
    const mcpRes = await callTool(env, tok.access_token!, 'list_accounts');
    assert.ok(!mcpRes.json.result?.isError, toolText(mcpRes));
    const mcpAccounts = JSON.parse(toolText(mcpRes)) as Array<{ id: number; aliases?: Array<{ email: string; name?: string }> }>;
    const workMcp = mcpAccounts.find((a) => a.id === env.accounts.work.id);
    const homeMcp = mcpAccounts.find((a) => a.id === env.accounts.home.id);
    assert.deepEqual(workMcp?.aliases, updated.aliases);
    assert.equal('aliases' in homeMcp!, false);
  });

  test('非法别名、重复别名或与主邮箱相同时返回 400', async () => {
    const web = await sessionBrowser();
    const invalidRes = await web.request(
      `/api/admin/accounts/${env.accounts.work.id}`,
      webReq('PATCH', { aliases: [{ email: 'not-an-email' }] }),
    );
    assert.equal(invalidRes.status, 400);

    const dupRes = await web.request(
      `/api/admin/accounts/${env.accounts.work.id}`,
      webReq('PATCH', {
        aliases: [
          { email: 'Dup@Company.Test', name: 'One' },
          { email: 'dup@company.test', name: 'Two' },
        ],
      }),
    );
    assert.equal(dupRes.status, 400);

    const sameAsPrimary = await web.request(
      `/api/admin/accounts/${env.accounts.work.id}`,
      webReq('PATCH', { aliases: [{ email: 'WORK@LOCAL.TEST' }] }),
    );
    assert.equal(sameAsPrimary.status, 400);

    // POST /api/admin/accounts 同样校验并保存别名
    const postSame = await web.request(
      '/api/admin/accounts',
      webReq('POST', {
        name: 'Bad',
        email: 'post-bad@local.test',
        imapHost: '127.0.0.1',
        imapPort: 993,
        imapSecure: true,
        username: 'post-bad@local.test',
        secret: 'pw',
        enabled: false,
        aliases: [{ email: 'POST-BAD@local.test' }],
      }),
    );
    assert.equal(postSame.status, 400);

    const postOk = await web.request(
      '/api/admin/accounts',
      webReq('POST', {
        name: 'With Alias',
        email: 'post-ok@local.test',
        imapHost: '127.0.0.1',
        imapPort: 993,
        imapSecure: true,
        username: 'post-ok@local.test',
        secret: 'pw',
        enabled: false,
        aliases: [{ email: 'Info@Post-Ok.Test', name: 'Info' }],
      }),
    );
    assert.equal(postOk.status, 201);
    const createdAcc = (await postOk.json()) as { id: number; aliases: Array<{ email: string; name?: string }> };
    assert.deepEqual(createdAcc.aliases, [{ email: 'info@post-ok.test', name: 'Info' }]);
    // 清理临时账户，不影响后续用例
    await web.request(`/api/admin/accounts/${createdAcc.id}`, {
      method: 'DELETE',
      headers: { origin: env.base, 'x-damail': '1' },
    });
  });
});

describe('草稿发件人校验与切换', () => {
  test('允许主地址与已配置别名，拒绝未配置地址，修改发件人会递增 revision', async () => {
    const web = await sessionBrowser();

    // 使用已配置别名创建草稿（不区分大小写）
    const createAlias = await web.request(
      '/api/v1/drafts',
      webReq('POST', {
        accountId: env.accounts.work.id,
        fromAddress: 'SALES@company.test',
        to: ['client@example.com'],
        subject: 'Offer',
        body: 'Hi',
      }),
    );
    assert.equal(createAlias.status, 201);
    const d1 = (await createAlias.json()) as { id: number; fromAddress: string | null; revision: number };
    assert.equal(d1.fromAddress, 'sales@company.test');

    // listDrafts 透出 fromAddress
    const listRes = await web.request('/api/v1/drafts?status=draft');
    assert.equal(listRes.status, 200);
    const list = (await listRes.json()) as Array<{ id: number; fromAddress: string | null }>;
    const listed = list.find((x) => x.id === d1.id);
    assert.equal(listed?.fromAddress, 'sales@company.test');

    // 任意未配置地址必须返回 400
    const forged = await web.request(
      '/api/v1/drafts',
      webReq('POST', {
        accountId: env.accounts.work.id,
        fromAddress: 'ceo@victim.example',
        to: ['client@example.com'],
      }),
    );
    assert.equal(forged.status, 400);

    // 传入主邮箱归一化为 null
    const primaryDraft = await web.request(
      '/api/v1/drafts',
      webReq('POST', {
        accountId: env.accounts.work.id,
        fromAddress: 'WORK@local.test',
        to: ['client@example.com'],
      }),
    );
    assert.equal(primaryDraft.status, 201);
    const dPrimary = (await primaryDraft.json()) as { fromAddress: string | null };
    assert.equal(dPrimary.fromAddress, null);

    // PATCH 切换为另一个别名会递增 revision
    const switchAlias = await web.request(`/api/v1/drafts/${d1.id}`, webReq('PATCH', { fromAddress: 'support@company.test' }));
    assert.equal(switchAlias.status, 200);
    const d2 = (await switchAlias.json()) as { fromAddress: string | null; revision: number };
    assert.equal(d2.fromAddress, 'support@company.test');
    assert.equal(d2.revision, d1.revision + 1);

    // PATCH 传非法地址返回 400
    const badPatch = await web.request(`/api/v1/drafts/${d1.id}`, webReq('PATCH', { fromAddress: 'other@evil.test' }));
    assert.equal(badPatch.status, 400);

    // 切换 accountId 且不显式传 fromAddress 时，原别名在新账户下无效则重置为 null
    const switchAccount = await web.request(`/api/v1/drafts/${d1.id}`, webReq('PATCH', { accountId: env.accounts.home.id }));
    assert.equal(switchAccount.status, 200);
    const d3 = (await switchAccount.json()) as { accountId: number; fromAddress: string | null };
    assert.equal(d3.accountId, env.accounts.home.id);
    assert.equal(d3.fromAddress, null);
  });
});

describe('回复 / 全部回复智能默认别名与自身地址去重', () => {
  test('回复发给别名的邮件自动选用该别名，replyAll 排除所有自身地址（主邮箱与全部别名）', async () => {
    const web = await sessionBrowser();
    const incoming = await insertMessage({
      fromAddress: 'customer@example.com',
      fromName: 'Customer',
      to: [
        { address: 'colleague@example.com', name: 'Colleague' },
        { address: 'SALES@company.test' },
      ],
      cc: [
        { address: 'support@company.test' },
        { address: 'work@local.test' },
        { address: 'partner@example.com' },
      ],
    });

    const replyAllRes = await web.request(
      '/api/v1/drafts',
      webReq('POST', { mode: 'replyAll', sourceMessageId: incoming.id }),
    );
    assert.equal(replyAllRes.status, 201);
    const replyAll = (await replyAllRes.json()) as {
      fromAddress: string | null;
      to: Array<{ address: string }>;
      cc: Array<{ address: string }>;
    };
    assert.equal(replyAll.fromAddress, 'sales@company.test');
    assert.deepEqual(
      replyAll.to.map((a) => a.address),
      ['customer@example.com'],
    );
    assert.deepEqual(
      replyAll.cc.map((a) => a.address),
      ['colleague@example.com', 'partner@example.com'],
    );
  });

  test('To 未命中时在 Cc 中匹配别名；主邮箱先命中 To 时保持主邮箱', async () => {
    const web = await sessionBrowser();

    const ccOnly = await insertMessage({
      fromAddress: 'vendor@example.com',
      to: [{ address: 'someone@example.com' }],
      cc: [{ address: 'support@company.test' }],
    });
    const r1 = (await (await web.request('/api/v1/drafts', webReq('POST', { mode: 'reply', sourceMessageId: ccOnly.id }))).json()) as {
      fromAddress: string | null;
    };
    assert.equal(r1.fromAddress, 'support@company.test');

    const primaryFirst = await insertMessage({
      fromAddress: 'vendor@example.com',
      to: [{ address: 'work@local.test' }],
      cc: [{ address: 'sales@company.test' }],
    });
    const r2 = (await (await web.request('/api/v1/drafts', webReq('POST', { mode: 'reply', sourceMessageId: primaryFirst.id }))).json()) as {
      fromAddress: string | null;
    };
    assert.equal(r2.fromAddress, null);
  });

  test('回复自己通过别名发出的邮件被识别为 fromSelf，收件人为原收件人且沿用该别名', async () => {
    const web = await sessionBrowser();
    const selfSent = await insertMessage({
      fromAddress: 'sales@company.test',
      fromName: 'Sales Team',
      to: [{ address: 'buyer@example.com' }],
      cc: [{ address: 'support@company.test' }, { address: 'manager@example.com' }],
    });
    const res = await web.request('/api/v1/drafts', webReq('POST', { mode: 'replyAll', sourceMessageId: selfSent.id }));
    assert.equal(res.status, 201);
    const d = (await res.json()) as {
      fromAddress: string | null;
      to: Array<{ address: string }>;
      cc: Array<{ address: string }>;
    };
    assert.equal(d.fromAddress, 'sales@company.test');
    assert.deepEqual(
      d.to.map((a) => a.address),
      ['buyer@example.com'],
    );
    assert.deepEqual(
      d.cc.map((a) => a.address),
      ['manager@example.com'],
    );
  });
});

describe('senderOf / buildMail 口径一致与别名删除后的草稿编辑与拦截', () => {
  test('senderOf 与 buildMail 一致；别名被删除后仍可继续保存草稿编辑，但 submit / send / buildMail 拒绝', async () => {
    const web = await sessionBrowser();
    const { senderOf } = await import('../src/services/drafts.js');
    const { buildMail } = await import('../src/services/send.js');

    const createRes = await web.request(
      '/api/v1/drafts',
      webReq('POST', {
        accountId: env.accounts.work.id,
        fromAddress: 'sales@company.test',
        to: ['client@example.com'],
        subject: 'Alias mail',
        body: 'Hello',
        bodyHtml: '<p>Hi <img src="data:image/png;base64,iVBORw0KGgo="></p>',
      }),
    );
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as { id: number };
    const draftRow = await env.db.query.drafts.findFirst({ where: eq(env.schema.drafts.id, created.id) });
    const accountRow = await env.db.query.accounts.findFirst({ where: eq(env.schema.accounts.id, env.accounts.work.id) });
    assert.ok(draftRow && accountRow);

    assert.deepEqual(senderOf(draftRow, accountRow), { address: 'sales@company.test', name: 'Sales Team' });
    const mail = await buildMail(draftRow, accountRow);
    assert.deepEqual(mail.from, { name: 'Sales Team', address: 'sales@company.test' });
    assert.match(String(mail.messageId), /@company\.test>$/);
    assert.match(String(mail.html), /cid:img1\.[0-9a-f]+@company\.test/);

    // 没有自定义 name 的别名回退到账户 displayName；若 displayName 也为空则只发裸地址（不回退到 account.name）
    const supportCreate = await web.request(
      '/api/v1/drafts',
      webReq('POST', {
        accountId: env.accounts.work.id,
        fromAddress: 'support@company.test',
        to: ['client@example.com'],
        subject: 'Support mail',
        body: 'Hello',
      }),
    );
    const supportId = ((await supportCreate.json()) as { id: number }).id;
    const supportDraft = await env.db.query.drafts.findFirst({ where: eq(env.schema.drafts.id, supportId) });
    assert.deepEqual(senderOf(supportDraft!, accountRow), { address: 'support@company.test', name: 'Work Primary' });
    assert.deepEqual(senderOf(supportDraft!, { ...accountRow, displayName: null }), { address: 'support@company.test', name: null });
    const supportMail = await buildMail(supportDraft!, accountRow);
    assert.deepEqual(supportMail.from, { name: 'Work Primary', address: 'support@company.test' });
    const bareMail = await buildMail(supportDraft!, { ...accountRow, displayName: null });
    assert.equal(bareMail.from, 'support@company.test');

    // 模拟管理员随后删掉了 support@company.test 别名
    const rmAlias = await web.request(
      `/api/admin/accounts/${env.accounts.work.id}`,
      webReq('PATCH', { aliases: [{ email: 'sales@company.test', name: 'Sales Team' }] }),
    );
    assert.equal(rmAlias.status, 200);
    const updatedAcc = await env.db.query.accounts.findFirst({ where: eq(env.schema.accounts.id, env.accounts.work.id) });
    assert.deepEqual(senderOf(supportDraft!, updatedAcc!), { address: 'support@company.test', name: 'Work Primary', invalid: true });

    // 删除别名后，网页自动保存（带原 accountId 与原 fromAddress）以及修改主题/正文仍应成功（200）
    const autoSave = await web.request(
      `/api/v1/drafts/${supportId}`,
      webReq('PATCH', {
        accountId: env.accounts.work.id,
        fromAddress: 'support@company.test',
        subject: 'Edited after alias removed',
        body: 'Still editable',
      }),
    );
    assert.equal(autoSave.status, 200);
    const edited = (await autoSave.json()) as { subject: string; body: string; fromAddress: string | null };
    assert.equal(edited.subject, 'Edited after alias removed');
    assert.equal(edited.body, 'Still editable');
    assert.equal(edited.fromAddress, 'support@company.test');

    // 但改写成其他未配置地址仍必须返回 400
    const badSwitch = await web.request(`/api/v1/drafts/${supportId}`, webReq('PATCH', { fromAddress: 'other-unconfigured@company.test' }));
    assert.equal(badSwitch.status, 400);

    // 提交审批、直接发送、以及 buildMail 都要拒绝已移除的别名
    const submitRes = await web.request(`/api/v1/drafts/${supportId}/submit`, webReq('POST', {}));
    assert.equal(submitRes.status, 400);
    const sendRes = await web.request(`/api/v1/drafts/${supportId}/send`, webReq('POST', {}));
    assert.equal(sendRes.status, 400);
    await assert.rejects(() => buildMail(supportDraft!, updatedAcc!));
  });
});

describe('pipeline 与 followups 将已配置别名视为自有地址', () => {
  test('pipeline.isOwnSender 识别主邮箱与别名；followups.findWaiting 识别别名发出的等回复邮件', async () => {
    const { isOwnSender } = await import('../src/services/pipeline.js');
    const { findWaiting } = await import('../src/services/followups.js');

    assert.equal(await isOwnSender('work@local.test'), true);
    assert.equal(await isOwnSender('SALES@company.test'), true);
    assert.equal(await isOwnSender('stranger@example.com'), false);

    // 3 天前通过别名发出且询问对方确认的邮件，应出现在等回复列表中
    const threeDaysAgo = new Date(Date.now() - 3 * 24 * 3600_000);
    const sentViaAlias = await insertMessage({
      fromAddress: 'sales@company.test',
      to: [{ name: 'External Client', address: 'client@external.example' }],
      subject: '合同确认',
      snippet: '请确认附件合同条款是否无误？',
      date: threeDaysAgo,
    });
    // 别名发给主邮箱（自己发给自己）不应出现在等回复列表中
    const sentToSelf = await insertMessage({
      fromAddress: 'sales@company.test',
      to: [{ address: 'work@local.test' }],
      subject: '给自己发备忘？',
      snippet: '请确认？',
      date: threeDaysAgo,
    });

    const waiting = await findWaiting({ accountIds: null });
    assert.ok(waiting.some((w) => w.threadId === sentViaAlias.threadId));
    assert.ok(!waiting.some((w) => w.threadId === sentToSelf.threadId));
  });
});

describe('MCP 工具支持发件别名', () => {
  test('create_draft / update_draft 校验别名并递增 revision，阻止未授权地址与审批篡改', async () => {
    const tok = await obtainTokens(env, { scope: 'mail:read mail:draft', mailboxes: [env.accounts.work.id] });

    // 合法别名创建
    const ok = await callTool(env, tok.access_token!, 'create_draft', {
      account_id: env.accounts.work.id,
      from_address: 'sales@company.test',
      to: ['client@example.com'],
      subject: 'MCP Alias',
      body: 'From sales',
    });
    assert.ok(!ok.json.result?.isError, toolText(ok));
    const draft = JSON.parse(toolText(ok)) as { id: number; fromAddress?: string };
    assert.equal(draft.fromAddress, 'sales@company.test');

    // 未配置地址被拒绝
    const bad = await callTool(env, tok.access_token!, 'create_draft', {
      account_id: env.accounts.work.id,
      from_address: 'spoof@other.example',
      to: ['client@example.com'],
      body: 'Nope',
    });
    assert.equal(bad.json.result?.isError, true);

    // 提交审批后，Agent 偷偷用 update_draft 改回主地址，网页按旧版本号审批必须返回 409
    await callTool(env, tok.access_token!, 'request_send', { id: draft.id });
    const web = await sessionBrowser();
    const reviewed = (await (await web.request(`/api/v1/drafts/${draft.id}`)).json()) as { revision: number; fromAddress: string | null };
    assert.equal(reviewed.fromAddress, 'sales@company.test');

    const badUpdate = await callTool(env, tok.access_token!, 'update_draft', { id: draft.id, from_address: 'fake@evil.test' });
    assert.equal(badUpdate.json.result?.isError, true);

    const resetPrimary = await callTool(env, tok.access_token!, 'update_draft', { id: draft.id, from_address: null });
    assert.ok(!resetPrimary.json.result?.isError, toolText(resetPrimary));
    const afterReset = JSON.parse(toolText(resetPrimary)) as { fromAddress?: string };
    assert.equal(afterReset.fromAddress, undefined);

    // 旧版本号批准被拒绝（因为 from_address 变更递增了 revision）
    const staleApprove = await web.request(`/api/v1/drafts/${draft.id}/send`, webReq('POST', { revision: reviewed.revision }));
    assert.equal(staleApprove.status, 409);
  });
});
