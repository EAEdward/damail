import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import { after, before, describe, test } from 'node:test';
import { Browser, PASSWORD, setup, type Env } from './helpers.js';

type MockMail = {
  id: number;
  accountId: number;
  type: number;
  from: string;
  fromName?: string;
  to: string;
  subject: string;
  time: string;
  unread: boolean;
  deleted: boolean;
  starred: boolean;
  messageId: string;
  inReplyTo?: string | null;
  recipient: string[];
  cc: string[];
  bcc: string[];
  text: string;
  html: string | null;
  attachments: Array<{ id: number; filename: string; mimeType: string; size: number; contentId?: string | null; inline: boolean; url: string }>;
};

let env: Env;
let web: Browser;
let mockServer: http.Server;
let mockUrl: string;
const VALID_KEY = 'cmk_test_valid_key_123456';

let mails: MockMail[] = [];
const callLog: Array<{ method: string; path: string; body: unknown }> = [];
const ATT_CONTENT = Buffer.from('hello from cloudmail attachment');

function startMockMailApi() {
  mockServer = http.createServer((req, res) => {
    const auth = req.headers.authorization || '';
    const path = (req.url || '/').split('?')[0]!;
    const sendJson = (status: number, payload: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    };

    if (req.method === 'GET' && path === '/api/mail/health') {
      return sendJson(200, { code: 200, message: 'success', data: { server: 'mail-api', version: '3.1.0', d1: { ok: true, emails: mails.length }, r2: true, kv: true, resend: true } });
    }

    if (auth !== `Bearer ${VALID_KEY}`) {
      return sendJson(401, { code: 401, message: 'invalid api key' });
    }

    if (req.method === 'GET' && path === '/api/mail/attachment/77') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': String(ATT_CONTENT.length) });
      res.end(ATT_CONTENT);
      return;
    }

    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      callLog.push({ method: req.method || 'POST', path, body });

      if (path === '/api/mailbox/list') {
        return sendJson(200, {
          code: 200,
          message: 'success',
          data: {
            total: 2,
            domains: ['example.com', 'custom.example'],
            list: [
              { accountId: 1, email: 'admin@example.com', total: 1, unread: 1 },
              { accountId: 2, email: 'agents@example.com', total: 1, unread: 0 },
            ],
          },
        });
      }

      if (path === '/api/mail/list') {
        const since = Number(body.since || 0);
        const list = mails.filter((m) => m.id > since).sort((a, b) => a.id - b.id);
        return sendJson(200, { code: 200, message: 'success', data: { total: list.length, page: 1, size: 100, list } });
      }

      if (path === '/api/mail/states') {
        const list = mails
          .slice()
          .sort((a, b) => a.id - b.id)
          .map((m) => ({ id: m.id, accountId: m.accountId, type: m.type, unread: m.unread, deleted: m.deleted, starred: m.starred }));
        return sendJson(200, { code: 200, message: 'success', data: { total: list.length, maxId: list.at(-1)?.id ?? 0, list } });
      }

      if (path === '/api/mail/read') {
        for (const id of body.ids || []) {
          const m = mails.find((x) => x.id === Number(id));
          if (m) m.unread = Boolean(body.unread);
        }
        return sendJson(200, { code: 200, message: 'success', data: { updated: (body.ids || []).length } });
      }

      if (path === '/api/mail/star') {
        for (const id of body.ids || []) {
          const m = mails.find((x) => x.id === Number(id));
          if (m) m.starred = !body.remove;
        }
        return sendJson(200, { code: 200, message: 'success', data: { ok: true } });
      }

      if (path === '/api/mail/delete') {
        if (body.hard) {
          mails = mails.filter((x) => !(body.ids || []).includes(x.id));
        } else if (body.restore) {
          for (const id of body.ids || []) {
            const m = mails.find((x) => x.id === Number(id));
            if (m) m.deleted = false;
          }
        } else {
          for (const id of body.ids || []) {
            const m = mails.find((x) => x.id === Number(id));
            if (m) m.deleted = true;
          }
        }
        return sendJson(200, { code: 200, message: 'success', data: { ok: true } });
      }

      if (path === '/api/mail/send') {
        return sendJson(200, { code: 200, message: 'success', data: { id: 're_sent_99', savedEmailId: 999 } });
      }

      return sendJson(404, { code: 404, message: 'not found' });
    });
  });

  return new Promise<void>((resolve) => {
    mockServer.listen(0, '127.0.0.1', () => {
      const addr = mockServer.address() as AddressInfo;
      mockUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
}

let cmAccountId = 0;

before(async () => {
  mails = [
    {
      id: 101,
      accountId: 1,
      type: 0,
      from: 'alice@example.com',
      fromName: 'Alice',
      to: 'admin@example.com',
      subject: 'Welcome to CloudMail',
      time: '2026-12-19 18:00:00',
      unread: true,
      deleted: false,
      starred: false,
      messageId: '<cm-101@example.com>',
      inReplyTo: null,
      recipient: ['admin@example.com'],
      cc: [],
      bcc: [],
      text: 'Plain welcome body',
      html: '<p>HTML welcome body</p>',
      attachments: [{ id: 77, filename: 'note.txt', mimeType: 'text/plain', size: ATT_CONTENT.length, inline: false, url: '/api/mail/attachment/77' }],
    },
    {
      id: 102,
      accountId: 2,
      type: 1,
      from: 'agents@example.com',
      fromName: 'Agents',
      to: 'bob@example.com',
      subject: 'Sent Report',
      time: '2026-12-19 18:05:00',
      unread: false,
      deleted: false,
      starred: true,
      messageId: '<cm-102@example.com>',
      inReplyTo: null,
      recipient: ['bob@example.com'],
      cc: [],
      bcc: [],
      text: 'Report body',
      html: null,
      attachments: [],
    },
  ];

  await startMockMailApi();
  env = await setup();
  web = new Browser(env.base);
  const login = await web.request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: PASSWORD }),
  });
  assert.equal(login.status, 200);
});

after(async () => {
  mockServer.close();
  await env.close();
});

describe('CloudMail protocol integration', () => {
  test('tests connection (valid + invalid key), creates account, and preserves protocol on PATCH secret', async () => {
    const badTest = await web.request('/api/admin/accounts/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-damail': '1' },
      body: JSON.stringify({ protocol: 'cloudmail', imapHost: mockUrl, secret: 'wrong-key' }),
    });
    assert.equal(badTest.status, 200);
    const badData = (await badTest.json()) as { ok: boolean };
    assert.equal(badData.ok, false);

    const okTest = await web.request('/api/admin/accounts/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-damail': '1' },
      body: JSON.stringify({ protocol: 'cloudmail', imapHost: mockUrl, secret: VALID_KEY }),
    });
    assert.equal(okTest.status, 200);
    const okData = (await okTest.json()) as { ok: boolean; cloudmail: boolean; mailboxes: number; version: string };
    assert.equal(okData.ok, true);
    assert.equal(okData.cloudmail, true);
    assert.equal(okData.mailboxes, 2);
    assert.equal(okData.version, '3.1.0');

    const createRes = await web.request('/api/admin/accounts', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-damail': '1' },
      body: JSON.stringify({
        name: 'CloudMail',
        email: 'admin@example.com',
        protocol: 'cloudmail',
        imapHost: mockUrl,
        secret: VALID_KEY,
        enabled: false,
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as { id: number; protocol: string; authType: string };
    assert.equal(created.protocol, 'cloudmail');
    assert.equal(created.authType, 'apikey');
    cmAccountId = created.id;

    // Updating secret via PATCH must preserve protocol='cloudmail' and authType='apikey'
    const patchRes = await web.request(`/api/admin/accounts/${cmAccountId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-damail': '1' },
      body: JSON.stringify({ secret: VALID_KEY }),
    });
    assert.equal(patchRes.status, 200);
    const patched = (await patchRes.json()) as { protocol: string; authType: string };
    assert.equal(patched.protocol, 'cloudmail');
    assert.equal(patched.authType, 'apikey');
  });

  test('CloudMailWorker syncs INBOX/Sent/Trash with attachments & Delivered-To, then reconciles states and actions', async () => {
    const { CloudMailWorker } = await import('../src/sync/cloudmail-worker.js');
    const { setFlags, moveMessages, deleteMessages } = await import('../src/services/actions.js');

    const worker = new CloudMailWorker(cmAccountId);
    const acc = await env.db.query.accounts.findFirst({ where: eq(env.schema.accounts.id, cmAccountId) });
    assert.ok(acc);

    // Sent from agents@example.com -> auto-discovered alias; also test 1-message domain & 1-message disposable
    mails.push(
      {
        id: 103,
        accountId: 3,
        type: 0,
        from: 'svc@github.com',
        to: 'github001@custom.example',
        subject: 'GitHub',
        time: '2026-12-19 18:10:00',
        unread: true,
        deleted: false,
        starred: false,
        messageId: '<cm-103@github.com>',
        inReplyTo: null,
        recipient: ['github001@custom.example'],
        cc: [],
        bcc: [],
        text: 'gh',
        html: null,
        attachments: [],
      },
      {
        id: 104,
        accountId: 4,
        type: 0,
        from: 'bot@site.com',
        to: '7xxbyrtczi@temp.example',
        subject: 'Code',
        time: '2026-12-19 18:11:00',
        unread: true,
        deleted: false,
        starred: false,
        messageId: '<cm-104@site.com>',
        inReplyTo: null,
        recipient: ['7xxbyrtczi@temp.example'],
        cc: [],
        bcc: [],
        text: 'code',
        html: null,
        attachments: [],
      },
    );

    await worker.syncOnce(acc);

    const accAfterSync = await env.db.query.accounts.findFirst({ where: eq(env.schema.accounts.id, cmAccountId) });
    const aliasMap = new Map((accAfterSync?.aliases ?? []).map((a) => [a.email, a]));
    assert.equal(aliasMap.get('agents@example.com')?.source, 'auto');
    assert.equal(aliasMap.get('agents@example.com')?.kind, 'alias');
    assert.equal(aliasMap.get('github001@custom.example')?.source, 'auto');
    assert.equal(aliasMap.get('github001@custom.example')?.kind, 'domain');
    assert.equal(aliasMap.get('7xxbyrtczi@temp.example')?.source, 'auto');
    assert.equal(aliasMap.get('7xxbyrtczi@temp.example')?.kind, 'disposable');

    const fList = await env.db.select().from(env.schema.folders).where(eq(env.schema.folders.accountId, cmAccountId));
    assert.equal(fList.length, 3);
    const inbox = fList.find((f) => f.specialUse === '\\Inbox')!;
    const sent = fList.find((f) => f.specialUse === '\\Sent')!;

    const localMsgs = await env.db.select().from(env.schema.messages).where(eq(env.schema.messages.accountId, cmAccountId));
    assert.equal(localMsgs.length, 4);
    const m101 = localMsgs.find((m) => m.remoteId === '101')!;
    const m102 = localMsgs.find((m) => m.remoteId === '102')!;
    const m104 = localMsgs.find((m) => m.remoteId === '104')!;
    assert.equal(m101.folderId, inbox.id);
    assert.equal(m101.seen, false);
    assert.equal(m101.hasAttachments, true);
    assert.deepEqual(m101.listInfo?.deliveredTo, ['admin@example.com']);
    assert.equal(m102.folderId, sent.id);
    assert.equal(m102.flagged, true);

    // Moving the 1-message disposable mail to Trash prunes its auto-discovered alias immediately
    await moveMessages({ accountIds: null }, [m104.id], 'trash');
    const accAfterTrash = await env.db.query.accounts.findFirst({ where: eq(env.schema.accounts.id, cmAccountId) });
    assert.equal(
      (accAfterTrash?.aliases ?? []).some((a) => a.email === '7xxbyrtczi@temp.example'),
      false,
    );

    // Local actions write back to CloudMail API
    await setFlags({ accountIds: null }, [m101.id], { seen: true, flagged: true });
    assert.equal(mails.find((m) => m.id === 101)?.unread, false);
    assert.equal(mails.find((m) => m.id === 101)?.starred, true);

    // Unsupported move (`archive`) throws 400
    await assert.rejects(() => moveMessages({ accountIds: null }, [m101.id], 'archive'));

    // Move to Trash -> soft delete; restore to Inbox -> restore: true
    await moveMessages({ accountIds: null }, [m101.id], 'trash');
    assert.equal(mails.find((m) => m.id === 101)?.deleted, true);

    await moveMessages({ accountIds: null }, [m101.id], 'inbox');
    assert.equal(mails.find((m) => m.id === 101)?.deleted, false);

    // Reconcile remote deletion + flag flip via /api/mail/states
    mails.find((m) => m.id === 101)!.unread = true;
    mails = mails.filter((m) => m.id !== 102);
    await worker.syncOnce(acc);
    const afterReconcile = await env.db.select().from(env.schema.messages).where(eq(env.schema.messages.accountId, cmAccountId));
    assert.equal(afterReconcile.length, 3);
    assert.equal(afterReconcile.find((m) => m.remoteId === '101')?.seen, false);

    // Hard delete from Trash calls /api/mail/delete { hard: true }
    await moveMessages({ accountIds: null }, [m101.id], 'trash');
    await deleteMessages({ accountIds: null }, [m101.id]);
    assert.equal(mails.some((m) => m.id === 101), false);
    assert.equal((await env.db.select().from(env.schema.messages).where(eq(env.schema.messages.remoteId, '101'))).length, 0);
    assert.ok(callLog.some((c) => c.path === '/api/mail/delete' && (c.body as { hard?: boolean }).hard === true));

    // Also test send payload helper directly through /api/mail/send
    const { cloudmailApiKey, cloudmailJson } = await import('../src/sync/cloudmail.js');
    await cloudmailJson(acc.imapHost, cloudmailApiKey(acc), '/api/mail/send', {
      method: 'POST',
      body: {
        from: 'admin@example.com',
        to: ['target@example.com'],
        subject: 'Hi',
        text: 'plain',
        html: '<p>html</p>',
        attachments: [{ filename: 'a.txt', content: Buffer.from('abc').toString('base64') }],
      },
    });
    assert.ok(callLog.some((c) => c.path === '/api/mail/send'));
  });
});
