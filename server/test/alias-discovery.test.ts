import assert from 'node:assert/strict';
import { eq } from 'drizzle-orm';
import { after, before, describe, test } from 'node:test';
import { Browser, PASSWORD, setup, type Env } from './helpers.js';

let env: Env;
let web: Browser;
let accId: number;
let inboxId: number;
let sentId: number;

let discovery: typeof import('../src/services/alias-discovery.js');

before(async () => {
  env = await setup();
  discovery = await import('../src/services/alias-discovery.js');

  web = new Browser(env.base);
  const login = await web.request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: PASSWORD }),
  });
  assert.equal(login.status, 200);

  accId = env.accounts.work.id;
  await env.db
    .update(env.schema.accounts)
    .set({ email: 'main.user@gmail.com', aliases: [{ email: 'existing@gmail.com', name: 'Existing' }] })
    .where(eq(env.schema.accounts.id, accId));

  const inbox = (await env.db.select().from(env.schema.folders).where(eq(env.schema.folders.accountId, accId)))[0]!;
  inboxId = inbox.id;
  const [sent] = await env.db
    .insert(env.schema.folders)
    .values({ accountId: accId, path: 'Sent', name: '已发送', specialUse: '\\Sent', syncEnabled: true })
    .returning();
  sentId = sent!.id;

  const baseMsg = {
    accountId: accId,
    subject: 'Test',
    fromAddress: 'sender@example.com',
    to: [{ address: 'main.user@gmail.com' }],
    cc: [],
    date: new Date('2026-12-18T10:00:00Z'),
    snippet: 's',
    searchText: 'test',
    flags: [],
    seen: true,
  };

  await env.db.insert(env.schema.messages).values([
    // Noise: primary dot variant, outlook shadow, noreply
    { ...baseMsg, folderId: inboxId, uid: 501, threadId: 't501', messageId: '<501@t>', listInfo: { deliveredTo: ['mainuser@gmail.com'] } },
    { ...baseMsg, folderId: inboxId, uid: 502, threadId: 't502', messageId: '<502@t>', listInfo: { deliveredTo: ['outlook_7d227487ca0177c2@outlook.com'] } },
    { ...baseMsg, folderId: inboxId, uid: 503, threadId: 't503', messageId: '<503@t>', listInfo: { deliveredTo: ['noreply@example.com'] } },
    // Domain alias (3 msgs -> autoAdopt = true)
    { ...baseMsg, folderId: inboxId, uid: 504, threadId: 't504', messageId: '<504@t>', listInfo: { deliveredTo: ['github001@custom.example'] } },
    { ...baseMsg, folderId: inboxId, uid: 505, threadId: 't505', messageId: '<505@t>', listInfo: { deliveredTo: ['github001@custom.example'] } },
    { ...baseMsg, folderId: inboxId, uid: 506, threadId: 't506', messageId: '<506@t>', listInfo: { deliveredTo: ['github001@custom.example'] } },
    // Plus subaddress (2 msgs -> autoAdopt = true, suggestedName = 'billing')
    { ...baseMsg, folderId: inboxId, uid: 507, threadId: 't507', messageId: '<507@t>', listInfo: { deliveredTo: ['main.user+billing@gmail.com'] } },
    { ...baseMsg, folderId: inboxId, uid: 508, threadId: 't508', messageId: '<508@t>', listInfo: { deliveredTo: ['main.user+billing@gmail.com'] } },
    // Relay (3 msgs -> autoAdopt = true)
    { ...baseMsg, folderId: inboxId, uid: 509, threadId: 't509', messageId: '<509@t>', listInfo: { deliveredTo: ['p27b69ygrw@privaterelay.appleid.com'] } },
    { ...baseMsg, folderId: inboxId, uid: 510, threadId: 't510', messageId: '<510@t>', listInfo: { deliveredTo: ['p27b69ygrw@privaterelay.appleid.com'] } },
    { ...baseMsg, folderId: inboxId, uid: 511, threadId: 't511', messageId: '<511@t>', listInfo: { deliveredTo: ['p27b69ygrw@privaterelay.appleid.com'] } },
    // Disposable random (1 msg -> disposable, autoAdopt = false)
    { ...baseMsg, folderId: inboxId, uid: 512, threadId: 't512', messageId: '<512@t>', listInfo: { deliveredTo: ['7xxbyrtczi@temp.example'] } },
    { ...baseMsg, folderId: inboxId, uid: 513, threadId: 't513', messageId: '<513@t>', listInfo: { deliveredTo: ['cpmsn398h6@temp.example'] } },
    // Sent from alias (1 sent -> autoAdopt = true)
    { ...baseMsg, folderId: sentId, uid: 514, threadId: 't514', messageId: '<514@t>', fromAddress: 'work.alias@qq.com', listInfo: {} },
  ]);
});

after(async () => {
  await env.close();
});

describe('alias discovery pure helpers', () => {
  test('isNoiseAlias filters primary, Gmail dot variants, Outlook shadow, and system locals', () => {
    assert.equal(discovery.isNoiseAlias('main.user@gmail.com', 'main.user@gmail.com'), true);
    assert.equal(discovery.isNoiseAlias('alex.river.dev@gmail.com', 'alexriverdev@gmail.com'), true);
    assert.equal(discovery.isNoiseAlias('main.user+shop@gmail.com', 'main.user@gmail.com'), false);
    assert.equal(discovery.isNoiseAlias('outlook_7d227487ca0177c2@outlook.com', 'user1001@qq.com'), true);
    assert.equal(discovery.isNoiseAlias('no-reply@service.com', 'me@gmail.com'), true);
    assert.equal(discovery.isNoiseAlias('github001@custom.example', 'me@gmail.com'), false);
  });

  test('isLikelyRandomDisposable distinguishes human-readable names from random strings', () => {
    for (const readable of ['github001', 'project002', 'muse.us03', 'right01', 'myname']) {
      assert.equal(discovery.isLikelyRandomDisposable(readable), false, `expected readable: ${readable}`);
    }
    for (const random of ['7xxbyrtczi', 'cpmsn398h6', 'd4i7mmadl3', 'mvbkddbsaz', '2fkni280bc', 'uppbglqyq']) {
      assert.equal(discovery.isLikelyRandomDisposable(random), true, `expected disposable: ${random}`);
    }
  });

  test('classifyAliasCandidate covers all 5 categories', () => {
    assert.equal(
      discovery.classifyAliasCandidate('p27b69ygrw@privaterelay.appleid.com', 'me@gmail.com', { messageCount: 4, sentCount: 0 }).kind,
      'relay',
    );
    const plus = discovery.classifyAliasCandidate('me+receipts@gmail.com', 'me@gmail.com', { messageCount: 2, sentCount: 0 });
    assert.equal(plus.kind, 'plus');
    assert.equal(plus.suggestedName, 'receipts');
    assert.equal(plus.autoAdopt, true);

    assert.equal(
      discovery.classifyAliasCandidate('7xxbyrtczi@temp.example', 'me@gmail.com', { messageCount: 1, sentCount: 0 }).kind,
      'disposable',
    );
    assert.equal(
      discovery.classifyAliasCandidate('github001@custom.example', 'me@gmail.com', { messageCount: 20, sentCount: 0 }).kind,
      'domain',
    );
    assert.equal(
      discovery.classifyAliasCandidate('work.alias@qq.com', 'me@gmail.com', { messageCount: 1, sentCount: 1 }).kind,
      'alias',
    );
  });
});

describe('alias discovery DB & API integration', () => {
  test('scanAccountAliases discovers and classifies without noise', async () => {
    const res = await web.request(`/api/admin/accounts/${accId}/scan-aliases`, { method: 'POST', body: JSON.stringify({}), headers: { 'content-type': 'application/json', 'x-damail': '1' } });
    assert.equal(res.status, 200);
    const data = await res.json();
    const emails = data.candidates.map((c: { email: string }) => c.email);
    assert.equal(emails.includes('mainuser@gmail.com'), false);
    assert.equal(emails.includes('outlook_7d227487ca0177c2@outlook.com'), false);
    assert.equal(emails.includes('noreply@example.com'), false);

    const byEmail = new Map<string, { email: string; kind: string; autoAdopt: boolean }>(
      data.candidates.map((c: { email: string; kind: string; autoAdopt: boolean }) => [c.email, c]),
    );
    assert.equal(byEmail.get('github001@custom.example')?.kind, 'domain');
    assert.equal(byEmail.get('github001@custom.example')?.autoAdopt, true);
    assert.equal(byEmail.get('main.user+billing@gmail.com')?.kind, 'plus');
    assert.equal(byEmail.get('p27b69ygrw@privaterelay.appleid.com')?.kind, 'relay');
    assert.equal(byEmail.get('work.alias@qq.com')?.kind, 'alias');
    assert.equal(byEmail.get('7xxbyrtczi@temp.example')?.kind, 'disposable');
    assert.equal(byEmail.get('7xxbyrtczi@temp.example')?.autoAdopt, false);
  });

  test('apply mode adopts recommended aliases, skips disposables, backfills existing kind, and respects ignore list', async () => {
    const applyRes = await web.request(`/api/admin/accounts/${accId}/scan-aliases`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-damail': '1' },
      body: JSON.stringify({ apply: true }),
    });
    assert.equal(applyRes.status, 200);
    const applied = await applyRes.json();
    assert.equal(applied.backfilled, 1);

    const addedEmails = applied.added.map((a: { email: string }) => a.email).sort();
    assert.deepEqual(addedEmails, [
      'github001@custom.example',
      'main.user+billing@gmail.com',
      'p27b69ygrw@privaterelay.appleid.com',
      'work.alias@qq.com',
    ]);

    // Existing manual alias gets kind backfilled without overwriting name/source
    const existing = applied.aliases.find((a: { email: string }) => a.email === 'existing@gmail.com');
    assert.equal(existing.name, 'Existing');
    assert.equal(existing.kind, 'alias');
    assert.equal(existing.source, 'manual');

    // Removing an auto-discovered alias via PATCH adds it to ignore list so re-scan won't re-add it
    const remaining = applied.aliases.filter((a: { email: string }) => a.email !== 'work.alias@qq.com');
    const patchRes = await web.request(`/api/admin/accounts/${accId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-damail': '1' },
      body: JSON.stringify({ aliases: remaining }),
    });
    assert.equal(patchRes.status, 200);

    const rescan = await discovery.applyScannedAliases(accId);
    assert.equal(rescan?.added.length, 0);
    assert.equal(
      rescan?.aliases.some((a) => a.email === 'work.alias@qq.com'),
      false,
    );
    const ignored = await discovery.getIgnoredAliases(accId);
    assert.ok(ignored.includes('work.alias@qq.com'));

    // Batch endpoint scans enabled accounts
    await env.db.update(env.schema.accounts).set({ enabled: true }).where(eq(env.schema.accounts.id, accId));
    const batchRes = await web.request('/api/admin/accounts/scan-aliases', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-damail': '1' },
      body: JSON.stringify({ apply: false }),
    });
    assert.equal(batchRes.status, 200);
    const batch = await batchRes.json();
    assert.ok(batch.totalDiscovered >= 5);
  });

  test('pruneEmptyAutoAliases removes emptied auto aliases, keeps manual aliases, does not ignore pruned ones, and includeEmails marks manual', async () => {
    // 1. Add a \Trash folder and move all messages for auto alias `p27b69ygrw@privaterelay.appleid.com` into Trash
    const [trash] = await env.db
      .insert(env.schema.folders)
      .values({ accountId: accId, path: 'Trash', name: '已删除', specialUse: '\\Trash', syncEnabled: true })
      .returning();
    await env.db
      .update(env.schema.messages)
      .set({ folderId: trash!.id })
      .where(eq(env.schema.messages.uid, 509));
    await env.db
      .update(env.schema.messages)
      .set({ folderId: trash!.id })
      .where(eq(env.schema.messages.uid, 510));
    await env.db
      .update(env.schema.messages)
      .set({ folderId: trash!.id })
      .where(eq(env.schema.messages.uid, 511));

    const pruned = await discovery.pruneEmptyAutoAliases(accId);
    assert.deepEqual(pruned.removed, ['p27b69ygrw@privaterelay.appleid.com']);
    assert.equal(
      pruned.aliases.some((a) => a.email === 'p27b69ygrw@privaterelay.appleid.com'),
      false,
    );
    // Manual alias with 0 messages (`existing@gmail.com`) MUST remain
    assert.equal(
      pruned.aliases.some((a) => a.email === 'existing@gmail.com' && a.source === 'manual'),
      true,
    );
    // Pruned auto alias MUST NOT be placed into alias_scan_ignored
    const ignored = await discovery.getIgnoredAliases(accId);
    assert.equal(ignored.includes('p27b69ygrw@privaterelay.appleid.com'), false);

    // 2. Restore those messages back to Inbox -> auto-scan re-discovers the alias
    await env.db
      .update(env.schema.messages)
      .set({ folderId: inboxId })
      .where(eq(env.schema.messages.uid, 509));
    await env.db
      .update(env.schema.messages)
      .set({ folderId: inboxId })
      .where(eq(env.schema.messages.uid, 510));
    await env.db
      .update(env.schema.messages)
      .set({ folderId: inboxId })
      .where(eq(env.schema.messages.uid, 511));

    const restored = await discovery.applyScannedAliases(accId);
    assert.equal(
      restored?.added.some((a) => a.email === 'p27b69ygrw@privaterelay.appleid.com' && a.source === 'auto'),
      true,
    );

    // 3. Explicitly importing via includeEmails marks it `source: 'manual'` so emptying its mail won't prune it
    const imp = await discovery.applyScannedAliases(accId, { includeEmails: ['7xxbyrtczi@temp.example'] });
    const importedEntry = imp?.aliases.find((a) => a.email === '7xxbyrtczi@temp.example');
    assert.equal(importedEntry?.source, 'manual');

    await env.db
      .update(env.schema.messages)
      .set({ folderId: trash!.id })
      .where(eq(env.schema.messages.uid, 512));
    const prunedAfterManual = await discovery.pruneEmptyAutoAliases(accId);
    assert.equal(
      prunedAfterManual.aliases.some((a) => a.email === '7xxbyrtczi@temp.example'),
      true,
    );
  });
});
