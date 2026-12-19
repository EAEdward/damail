import assert from 'node:assert/strict';
import { eq } from 'drizzle-orm';
import { after, before, describe, test } from 'node:test';
import { Browser, PASSWORD, setup, type Env } from './helpers.js';

let env: Env;
let web: Browser;
let accId: number;
let inboxId: number;
let sentId: number;
let draftsId: number;

before(async () => {
  env = await setup({
    ACCOUNT_ALIASES: 'work@local.test:alias1@gmail.com,alias2@custom.test',
  });
  const { syncEnvAccountAliases } = await import('../src/services/account-aliases.js');
  await syncEnvAccountAliases();

  web = new Browser(env.base);
  const login = await web.request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: PASSWORD }),
  });
  assert.equal(login.status, 200);

  accId = env.accounts.work.id;
  const inbox = (await env.db.select().from(env.schema.folders).where(eq(env.schema.folders.accountId, accId)))[0]!;
  inboxId = inbox.id;
  const [sent, draftFolder] = await env.db
    .insert(env.schema.folders)
    .values([
      { accountId: accId, path: 'Sent', name: '已发送', specialUse: '\\Sent', syncEnabled: true },
      { accountId: accId, path: 'Drafts', name: '草稿', specialUse: '\\Drafts', syncEnabled: true },
    ])
    .returning();
  sentId = sent!.id;
  draftsId = draftFolder!.id;

  await env.db.insert(env.schema.messages).values([
    {
      accountId: accId,
      folderId: inboxId,
      uid: 101,
      threadId: 'thr-alias-1',
      messageId: '<a1@ext.test>',
      subject: 'To alias 1 direct',
      fromAddress: 'ext1@example.com',
      to: [{ address: 'alias1@gmail.com' }],
      listInfo: { deliveredTo: ['work@local.test'] },
      seen: false,
      date: new Date('2026-12-18T10:00:00Z'),
    },
    {
      accountId: accId,
      folderId: inboxId,
      uid: 102,
      threadId: 'thr-alias-1-dot',
      messageId: '<a1d@ext.test>',
      subject: 'To alias 1 dot variant',
      fromAddress: 'ext2@example.com',
      to: [{ address: 'a.lias1@gmail.com' }],
      seen: true,
      date: new Date('2026-12-18T10:01:00Z'),
    },
    {
      accountId: accId,
      folderId: inboxId,
      uid: 103,
      threadId: 'thr-alias-2',
      messageId: '<a2@ext.test>',
      subject: 'Forwarded to alias 2',
      fromAddress: 'ext3@example.com',
      to: [{ address: 'cloudflare-forward@unknown.test' }],
      listInfo: { deliveredTo: ['alias2@custom.test'] },
      seen: false,
      date: new Date('2026-12-18T10:02:00Z'),
    },
    {
      accountId: accId,
      folderId: sentId,
      uid: 201,
      threadId: 'thr-sent-alias2',
      messageId: '<s2@local.test>',
      subject: 'Sent from alias 2',
      fromAddress: 'alias2@custom.test',
      to: [{ address: 'customer@example.com' }],
      seen: true,
      date: new Date('2026-12-18T10:03:00Z'),
    },
    {
      accountId: accId,
      folderId: draftsId,
      uid: 301,
      threadId: 'thr-draft-alias1',
      messageId: '<d1@local.test>',
      subject: 'Draft from alias 1',
      fromAddress: 'alias1@gmail.com',
      to: [],
      seen: true,
      date: new Date('2026-12-18T10:04:00Z'),
    },
  ]);
});

after(async () => {
  await env?.close();
});

describe('3-level per-alias folders & filtering API', () => {
  test('syncs ACCOUNT_ALIASES and exposes accurate aliasCounts per folder', async () => {
    const res = await web.request(`/api/v1/folders?account=${accId}`);
    assert.equal(res.status, 200);
    const folders = (await res.json()) as Array<{ id: number; aliasCounts?: Record<string, { total: number; unread: number }> }>;
    const inbox = folders.find((f) => f.id === inboxId)!;
    const sent = folders.find((f) => f.id === sentId)!;
    const drafts = folders.find((f) => f.id === draftsId)!;

    // Seed message work-mail (1 unread) + alias1 (1 unread + 1 read) + alias2 (1 unread)
    assert.deepEqual(inbox.aliasCounts?.['work@local.test'], { total: 1, unread: 1 });
    assert.deepEqual(inbox.aliasCounts?.['alias1@gmail.com'], { total: 2, unread: 1 });
    assert.deepEqual(inbox.aliasCounts?.['alias2@custom.test'], { total: 1, unread: 1 });

    assert.deepEqual(sent.aliasCounts?.['alias2@custom.test'], { total: 1, unread: 0 });
    assert.deepEqual(drafts.aliasCounts?.['alias1@gmail.com'], { total: 1, unread: 0 });

    // Single-address home account has no aliasCounts
    const homeRes = await web.request(`/api/v1/folders?account=${env.accounts.home.id}`);
    const homeFolders = (await homeRes.json()) as Array<{ aliasCounts?: unknown }>;
    assert.equal(homeFolders[0]?.aliasCounts, undefined);
  });

  test('filters threads by alias across Inbox and Sent/Drafts and marks only that alias as read', async () => {
    const inboxAlias1 = await (await web.request(`/api/v1/threads?account=${accId}&alias=alias1%40gmail.com`)).json() as {
      items: Array<{ threadId: string }>;
    };
    assert.deepEqual(
      inboxAlias1.items.map((x) => x.threadId).sort(),
      ['thr-alias-1', 'thr-alias-1-dot'],
    );

    const inboxPrimary = await (await web.request(`/api/v1/threads?account=${accId}&alias=work%40local.test`)).json() as {
      items: Array<{ threadId: string }>;
    };
    assert.deepEqual(
      inboxPrimary.items.map((x) => x.threadId),
      ['t-work-mail'],
    );

    const sentAlias2 = await (await web.request(`/api/v1/threads?folder=${sentId}&alias=alias2%40custom.test`)).json() as {
      items: Array<{ threadId: string }>;
    };
    assert.deepEqual(
      sentAlias2.items.map((x) => x.threadId),
      ['thr-sent-alias2'],
    );

    const draftsAlias1 = await (await web.request(`/api/v1/threads?folder=${draftsId}&alias=alias1%40gmail.com`)).json() as {
      items: Array<{ threadId: string }>;
    };
    assert.deepEqual(
      draftsAlias1.items.map((x) => x.threadId),
      ['thr-draft-alias1'],
    );

    // Verify mark-read scoped unread lookup isolates strictly to alias1 without touching alias2 or primary
    const { unreadMessageIds } = await import('../src/services/mail.js');
    const [alias1UnreadMsg] = await env.db
      .select({ id: env.schema.messages.id })
      .from(env.schema.messages)
      .where(eq(env.schema.messages.threadId, 'thr-alias-1'));
    const [alias2UnreadMsg] = await env.db
      .select({ id: env.schema.messages.id })
      .from(env.schema.messages)
      .where(eq(env.schema.messages.threadId, 'thr-alias-2'));
    assert.deepEqual(await unreadMessageIds({ scope: { accountIds: null }, accountId: accId, alias: 'alias1@gmail.com' }), [alias1UnreadMsg!.id]);
    assert.deepEqual(await unreadMessageIds({ scope: { accountIds: null }, accountId: accId, alias: 'alias2@custom.test' }), [alias2UnreadMsg!.id]);
    assert.deepEqual(await unreadMessageIds({ scope: { accountIds: null }, accountId: accId, alias: 'work@local.test' }), [
      env.messages.work.id,
    ]);
  });

  test('auto-selects alias sender when replying to a deliveredTo forwarded email', async () => {
    const [msgRow] = await env.db
      .select()
      .from(env.schema.messages)
      .where(eq(env.schema.messages.threadId, 'thr-alias-2'));
    assert.ok(msgRow);
    const draftRes = await web.request('/api/v1/drafts', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-damail': '1' },
      body: JSON.stringify({ mode: 'reply', sourceMessageId: msgRow.id }),
    });
    assert.equal(draftRes.status, 201);
    const draft = (await draftRes.json()) as { fromAddress: string | null };
    assert.equal(draft.fromAddress, 'alias2@custom.test');
  });

  test('returns matched alias on ThreadSummary for multi-alias accounts and omits it on single-address accounts', async () => {
    const workThreads = (await (await web.request(`/api/v1/threads?account=${accId}`)).json()) as {
      items: Array<{ threadId: string; alias?: string }>;
    };
    const byId = new Map(workThreads.items.map((x) => [x.threadId, x.alias]));
    assert.equal(byId.get('thr-alias-1'), 'alias1@gmail.com');
    assert.equal(byId.get('thr-alias-1-dot'), 'alias1@gmail.com');
    assert.equal(byId.get('thr-alias-2'), 'alias2@custom.test');
    assert.equal(byId.get('t-work-mail'), 'work@local.test');

    const homeThreads = (await (await web.request(`/api/v1/threads?account=${env.accounts.home.id}`)).json()) as {
      items: Array<{ threadId: string; alias?: string }>;
    };
    assert.ok(homeThreads.items.length > 0);
    assert.equal(homeThreads.items[0]?.alias, undefined);
  });
});
