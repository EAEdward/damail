import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { after, describe, test } from 'node:test';

process.env.DATA_DIR = '/tmp/damail-tg-test';
process.env.PUBLIC_URL = 'https://mail.example.com';

const { signSession, signTgPreview, verifySession, verifyTgPreview } = await import('../src/lib/crypto.js');
const { cleanEmailBodyText, extractCleanMessageBody, needsLongEmailDigest } = await import('../src/services/ai.js');
const { buildTelegramPayload, parseTelegramChatIds } = await import('../src/services/notify.js');
const { guardInsight } = await import('../src/services/security.js');
const { renderTgEmailPage, sanitizeEmailHtml, tgPreviewUrl } = await import('../src/services/telegram-preview.js');
const { createApp } = await import('../src/app.js');
const { prompt } = await import('../src/services/catalog.js');
type MessageDetail = import('../src/services/mail.js').MessageDetail;

after(() => {
  rmSync('/tmp/damail-tg-test', { recursive: true, force: true });
});

function sampleMessage(overrides: Partial<MessageDetail> = {}): MessageDetail {
  return {
    id: 42,
    threadId: 'thread-abc',
    accountId: 1,
    accountEmail: 'me@example.com',
    folder: 'INBOX',
    folderSpecialUse: '\\Inbox',
    messageId: '<m-42@example.com>',
    inReplyTo: null,
    subject: 'Your verification code & login',
    from: { name: 'Acme <Team>', address: 'no-reply@acme.test' },
    to: [{ name: 'Me', address: 'me@example.com' }],
    cc: [],
    replyTo: [],
    date: '2026-12-17T12:00:00.000Z',
    seen: false,
    flagged: false,
    answered: false,
    text: 'Your verification code is 482910.',
    html: '<p>Hello <b>world</b></p>',
    attachments: [],
    truncated: false,
    size: 1024,
    insight: {
      category: 'verification',
      priority: 'normal',
      summary: 'Login code',
      needsReply: false,
      replyDismissed: false,
      extracted: { codes: ['482910'], amounts: [], dueDate: null, trackingNumbers: [], actionItems: [] },
      model: 'test-model',
      createdAt: new Date('2026-12-17T12:00:00.000Z'),
    },
    followUp: null,
    unsubscribe: null,
    translation: null,
    labels: [],
    security: null,
    ...overrides,
  };
}

describe('Telegram preview token signing', () => {
  test('signs and verifies valid tokens with distinct key scope', () => {
    const now = 1_700_000_000;
    const token = signTgPreview({ messageId: 123, exp: now + 3600 });
    assert.deepEqual(verifyTgPreview(token, now), { messageId: 123, exp: now + 3600 });

    // Tampered signature or body
    const [b, s] = token.split('.');
    assert.equal(verifyTgPreview(`${b}.x${s!.slice(1)}`, now), null);
    assert.equal(verifyTgPreview(`a${b!.slice(1)}.${s}`, now), null);

    // Expired token
    assert.equal(verifyTgPreview(token, now + 3600), null);
    assert.equal(verifyTgPreview(token, now + 4000), null);

    // Malformed
    assert.equal(verifyTgPreview('invalid'), null);
    assert.equal(verifyTgPreview('a.b.c'), null);

    // Domain separation: session token cannot verify as tg-preview token and vice versa
    const sessionTok = signSession({ messageId: 123, exp: now + 3600 });
    assert.equal(verifyTgPreview(sessionTok, now), null);
    assert.equal(verifySession(token), null);
  });

  test('generates HTTPS preview URL when PUBLIC_URL is HTTPS', () => {
    const url = tgPreviewUrl(77);
    assert.ok(url?.startsWith('https://mail.example.com/api/tg/email/'));
    const token = url!.split('/').pop()!;
    assert.equal(verifyTgPreview(token)?.messageId, 77);
  });
});

describe('Telegram notification payload', () => {
  test('parses and deduplicates multiple chatIds', () => {
    assert.deepEqual(parseTelegramChatIds('1001, 1002;1001\n-100999'), ['1001', '1002', '-100999']);
    assert.deepEqual(parseTelegramChatIds('  ,  '), []);
  });

  test('escapes HTML, highlights codes, and builds copy_text + action buttons', () => {
    const payload = buildTelegramPayload(
      {
        event: 'message.verification',
        title: 'Acme <Security> & Alerts',
        body: '验证码：482910\n备用码：AB-991\n详情 <点击>',
        url: 'https://mail.example.com/mail?thread=abc',
        copy: '482910',
        data: {
          messageId: 42,
          extracted: { codes: ['482910', 'AB-991'] },
        },
      },
      { previewUrl: 'https://mail.example.com/api/tg/email/tok' },
    );

    assert.equal(payload.parse_mode, 'HTML');
    assert.match(payload.text, /^<b>Acme &lt;Security&gt; &amp; Alerts<\/b>/);
    assert.ok(payload.text.includes('<code>482910</code>'));
    assert.ok(payload.text.includes('<code>AB-991</code>'));
    assert.ok(payload.text.includes('详情 &lt;点击&gt;'));

    const kb = payload.reply_markup?.inline_keyboard;
    assert.ok(kb);
    assert.deepEqual(kb[0], [{ text: '📋 482910', copy_text: { text: '482910' } }]);
    assert.deepEqual(kb[1], [{ text: '📋 AB-991', copy_text: { text: 'AB-991' } }]);
    assert.equal(kb[2]?.length, 2);
    assert.deepEqual(kb[2]?.[0], { text: '预览邮件', web_app: { url: 'https://mail.example.com/api/tg/email/tok' } });
    assert.deepEqual(kb[2]?.[1], { text: '打开 DaMail', url: 'https://mail.example.com/mail?thread=abc' });
  });

  test('omits localhost url buttons and reply_markup when empty, truncates long body cleanly', () => {
    const longBody = `${'A & B <tag> '.repeat(500)}END_MARKER`;
    const payload = buildTelegramPayload(
      {
        event: 'message.received',
        title: 'Normal Title',
        body: longBody,
        url: 'http://localhost:8787/mail?thread=1',
      },
      { previewUrl: null },
    );

    assert.equal(payload.reply_markup, undefined);
    assert.ok(payload.text.length <= 4096);
    assert.ok(!payload.text.includes('END_MARKER'));
    assert.ok(payload.text.startsWith('<b>Normal Title</b>'));
  });
});

describe('Telegram Mini App HTML sanitization & rendering', () => {
  test('strips dangerous tags/attributes, rewrites cid images, and secures links', () => {
    const dirty = `
      <html><head><style>@import "https://evil.test/x.css"; body { color: #111; } .x { background: expression(alert(1)); }</style></head>
      <body>
        <script>alert(1)</script>
        <iframe src="https://evil.test"></iframe>
        <form action="https://evil.test"><input name="p" /></form>
        <div onclick="alert(1)" srcdoc="<script>1</script>">Hi <a href="javascript:alert(1)">bad</a> <a href="https://good.test/p">good</a></div>
        <img src="cid:logo@acme" onerror="alert(2)" />
        <img src="https://cdn.acme.test/a.png" />
        <img src="data:image/svg+xml;base64,PHN2Zz4=" />
      </body></html>
    `;
    const cidMap = new Map([['logo@acme', 'data:image/png;base64,iVBORw0KGgo=']]);
    const clean = sanitizeEmailHtml(dirty, cidMap);

    assert.ok(!clean.includes('<script'));
    assert.ok(!clean.includes('<iframe'));
    assert.ok(!clean.includes('<form'));
    assert.ok(!clean.includes('onclick'));
    assert.ok(!clean.includes('onerror'));
    assert.ok(!clean.includes('srcdoc'));
    assert.ok(!clean.includes('javascript:'));
    assert.ok(!clean.includes('@import'));
    assert.ok(!clean.includes('expression('));
    assert.ok(!clean.includes('data:image/svg+xml'));
    assert.ok(clean.includes('src="data:image/png;base64,iVBORw0KGgo="'));
    assert.ok(clean.includes('href="https://good.test/p"'));
    assert.ok(clean.includes('rel="noopener noreferrer"'));
  });

  test('renders AI summary & code copy buttons, phishing alert, hides codes/summary on dangerous, plain fallback, and strict CSP', () => {
    const { html, csp } = renderTgEmailPage(
      sampleMessage({
        security: { verdict: 'suspicious', score: 65, signals: [], links: [], auth: {}, source: 'rules' },
      }),
    );
    assert.match(csp, /script-src 'nonce-[^']+'/);
    assert.match(csp, /frame-ancestors https:\/\/web\.telegram\.org/);
    assert.ok(html.includes('data-copy="482910"'));
    assert.ok(html.includes('<div class="summary-bar">'));
    assert.ok(html.includes('Login code'));
    assert.ok(html.includes('alert-warn'));
    assert.ok(html.includes('<template shadowrootmode="open">'));

    const danger = renderTgEmailPage(
      sampleMessage({
        security: { verdict: 'dangerous', score: 95, signals: [], links: [], auth: {}, source: 'rules' },
      }),
    );
    assert.ok(danger.html.includes('alert-danger'));
    assert.ok(!danger.html.includes('data-copy="482910"'));
    assert.ok(!danger.html.includes('<div class="summary-bar">'));

    const plain = renderTgEmailPage(sampleMessage({ html: null, text: 'Plain <text> 482910' }));
    assert.ok(plain.html.includes('<pre class="plain-body">Plain &lt;text&gt; 482910</pre>'));
  });

  test('cleanEmailBodyText & extractCleanMessageBody preserve facts while stripping invisible noise', () => {
    const raw = '  Hello\u200B   World \r\n\r\n\r\n\r\n Code:\uFEFF  482910   and   $19.99  ';
    assert.equal(cleanEmailBodyText(raw), 'Hello World\n\nCode: 482910 and $19.99');

    const htmlOnly = extractCleanMessageBody({
      textBody: null,
      htmlBody: '<p>账单金额：<b>¥120.50</b></p><img src="https://x.test/pixel.png" /><p>订单号：OD-998</p>',
      snippet: 'fallback',
    });
    assert.ok(htmlOnly.includes('¥120.50'));
    assert.ok(htmlOnly.includes('OD-998'));
  });

  test('buildTelegramPayload handles lossless short/medium body, AI-compressed digest, and dangerous suppression', () => {
    const baseNotice = {
      event: 'message.received',
      title: 'Stripe: Invoice & Shipment',
      body: 'fallback body',
      url: 'https://mail.example.com/mail?thread=t1',
      copy: '112233',
      data: {
        messageId: 42,
        mailbox: 'work@example.com',
        security: 'safe',
        categoryLabel: '账单与财务',
        priority: 'high',
        needsReply: true,
        summary: '请支付本月服务器账单并查收快递。',
        extracted: {
          codes: ['112233'],
          amounts: [{ value: 199, currency: 'USD', label: 'Cloud Server' }],
          dueDate: '2026-12-20',
          trackingNumbers: ['SF100200300'],
          actionItems: ['核对发票明细', '回复确认收货'],
        },
      },
    };

    // 1. Short lossless body (<= 400 chars): full body shown directly without redundant summary line
    const shortPayload = buildTelegramPayload(baseNotice, {
      previewUrl: 'https://mail.example.com/api/tg/email/tok',
      content: '验证码：112233，本期应付 USD 199，截止 2026-12-20。',
      compressed: false,
    });
    assert.ok(shortPayload.text.includes('📄 <b>正文：</b>'));
    assert.ok(!shortPayload.text.includes('📝 <b>摘要：</b>'));
    assert.ok(shortPayload.text.includes('<code>112233</code>'));

    // 2. Medium lossless body (> 400 chars): includes 1-line summary + full lossless body
    const mediumContent = `您好，这是账单明细：\n${'项目A - USD 10；'.repeat(45)}\n验证码：112233。`;
    const mediumPayload = buildTelegramPayload(baseNotice, {
      previewUrl: 'https://mail.example.com/api/tg/email/tok',
      content: mediumContent,
      compressed: false,
    });
    assert.ok(mediumPayload.text.length <= 4096);
    assert.ok(mediumPayload.text.includes('📝 <b>摘要：</b>请支付本月服务器账单并查收快递。'));
    assert.ok(mediumPayload.text.includes('📄 <b>正文：</b>'));
    assert.ok(mediumPayload.text.includes('验证码：<code>112233</code>'));

    // 3. Long AI-compressed digest (compressed: true): packs within 4096 limit with AI 精炼 label + metadata + buttons
    const aiPayload = buildTelegramPayload(baseNotice, {
      previewUrl: 'https://mail.example.com/api/tg/email/tok',
      content: `• 本月服务器费用 USD 199，验证码 112233\n• <重要> & 查收快递。${'详情条目 '.repeat(900)}`,
      compressed: true,
    });
    assert.ok(aiPayload.text.length <= 4096);
    assert.ok(aiPayload.text.includes('🏷 账单与财务'));
    assert.ok(aiPayload.text.includes('🔴 高优先级'));
    assert.ok(aiPayload.text.includes('⏳ 需回复'));
    assert.ok(aiPayload.text.includes('📬 work@example.com'));
    assert.ok(aiPayload.text.includes('📝 <b>AI 精炼：</b>'));
    assert.ok(aiPayload.text.includes('&lt;重要&gt; &amp; 查收快递'));
    assert.ok(aiPayload.text.includes('💰 USD 199（Cloud Server）'));
    assert.ok(aiPayload.text.includes('📦 单号：<code>SF100200300</code>'));
    assert.ok(aiPayload.text.includes('⏰ 截止：2026-12-20'));
    assert.ok(aiPayload.text.includes('✅ 待办：核对发票明细；回复确认收货'));

    const kb = aiPayload.reply_markup?.inline_keyboard;
    assert.deepEqual(kb?.[0], [{ text: '📋 112233', copy_text: { text: '112233' } }]);
    assert.deepEqual(kb?.[1], [{ text: '📦 SF100200300', copy_text: { text: 'SF100200300' } }]);
    assert.equal(kb?.[2]?.length, 2);

    // 4. Dangerous email suppresses body content and copy buttons
    const dangerPayload = buildTelegramPayload(
      {
        ...baseNotice,
        data: { ...baseNotice.data, security: 'dangerous', summary: '可疑钓鱼告警' },
      },
      { previewUrl: 'https://mail.example.com/api/tg/email/tok', content: 'Click http://evil.test now!', compressed: false },
    );
    assert.ok(dangerPayload.text.includes('疑似钓鱼邮件'));
    assert.ok(!dangerPayload.text.includes('evil.test'));
    assert.equal(dangerPayload.reply_markup?.inline_keyboard.length, 1);
  });

  test('needsLongEmailDigest checks escaped length threshold & guardInsight clears digest on dangerous', () => {
    assert.equal(needsLongEmailDigest({ textBody: 'Short email body', htmlBody: null, snippet: '' }), false);
    assert.equal(needsLongEmailDigest({ textBody: 'a'.repeat(2400), htmlBody: null, snippet: '' }), false);
    assert.equal(needsLongEmailDigest({ textBody: 'a'.repeat(2401), htmlBody: null, snippet: '' }), true);
    // HTML entities expand length beyond 2400
    assert.equal(needsLongEmailDigest({ textBody: '<'.repeat(700), htmlBody: null, snippet: '' }), true);

    const safe = {
      priority: 'high',
      needsReply: true,
      extracted: { codes: ['123456'], amounts: [], dueDate: null, trackingNumbers: [], actionItems: [], digest: '重要精炼正文' },
    };
    assert.equal(guardInsight(safe, 'safe').extracted.digest, '重要精炼正文');
    assert.equal(guardInsight(safe, 'suspicious').extracted.digest, '重要精炼正文');
    const dangerous = guardInsight(safe, 'dangerous');
    assert.equal(dangerous.extracted.digest, null);
    assert.deepEqual(dangerous.extracted.codes, []);
  });

  test('GET /api/tg/email/:token rejects invalid token with CSP and without X-Frame-Options', async () => {
    const app = createApp();
    const res = await app.request('/api/tg/email/invalid.token');
    assert.equal(res.status, 403);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(res.headers.get('x-frame-options'), null);
    assert.match(res.headers.get('content-security-policy') ?? '', /frame-ancestors https:\/\/web\.telegram\.org/);
  });

  test('built-in classify.digest and telegram.compress prompts render budget cleanly in zh-CN and en', () => {
    for (const [key, budget] of [
      ['classify.digest', 2000],
      ['telegram.compress', 2200],
    ] as const) {
      const zh = prompt(key, { budget }, 'zh-CN');
      const en = prompt(key, { budget }, 'en');
      assert.ok(zh.includes(String(budget)), `${key} zh-CN includes budget`);
      assert.ok(en.includes(String(budget)), `${key} en includes budget`);
      assert.ok(!zh.includes('{{') && !en.includes('{{'), `${key} has no unresolved template placeholders`);
      assert.ok(!/[\u4e00-\u9fff]/.test(en), `${key} en contains no Chinese characters`);
    }
  });
});
