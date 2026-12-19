import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { after, describe, test } from 'node:test';

process.env.DATA_DIR = '/tmp/damail-alias-test';

const { DELIVERY_SCAN_VERSION, parseDeliveryRecipients, parseListHeaders } = await import('../src/lib/list-headers.js');
const { classifyMessageAliases, parseEnvAccountAliases } = await import('../src/services/account-aliases.js');
const { resolveMatchedMailbox } = await import('../src/services/pipeline.js');
const { recipientAddressesOf, ruleInput, ruleMatches } = await import('../src/services/rules.js');
type Message = import('../src/db/schema.js').Message;

after(() => {
  rmSync('/tmp/damail-alias-test', { recursive: true, force: true });
});

function sampleMsg(overrides: Partial<Message> = {}): Message {
  return {
    id: 1,
    accountId: 1,
    folderId: 1,
    uid: 10,
    remoteId: null,
    messageId: '<msg@example.com>',
    threadId: 'thr-1',
    inReplyTo: null,
    references: [],
    subject: 'Welcome',
    fromName: 'Sender',
    fromAddress: 'sender@service.test',
    to: [{ address: 'undisclosed-recipients@service.test' }],
    cc: [],
    replyTo: [],
    date: new Date('2026-12-17T12:00:00Z'),
    snippet: 'hi',
    textBody: 'hello',
    htmlBody: null,
    attachments: [],
    hasAttachments: false,
    flags: [],
    seen: false,
    flagged: false,
    answered: false,
    size: 200,
    truncated: false,
    rawPath: null,
    listInfo: null,
    searchText: 'Welcome hello',
    createdAt: new Date('2026-12-17T12:00:00Z'),
    ...overrides,
  };
}

describe('Delivery header alias extraction', () => {
  test('extracts and deduplicates Delivered-To, X-Original-To, Envelope-To, X-QQ-Rcpt, and Received for headers', () => {
    const raw = Buffer.from(
      [
        'Delivered-To: Alex+Shop@gmail.com',
        'X-Original-To: <alias@stalwart.example>',
        'Envelope-To: Alex+Shop@gmail.com, catchall@custom.test',
        'X-QQ-Rcpt: 100001@qq.com',
        'Received: from mx.example.com by mail.outlook.com for <alex@outlook.com>; Thu, 17 Dec 2026 12:00:00 +0000',
        'List-Id: <news.custom.test>',
        '',
        'Body',
      ].join('\r\n'),
    );

    const addrs = parseDeliveryRecipients(raw);
    assert.deepEqual(addrs, [
      'alex+shop@gmail.com',
      'alias@stalwart.example',
      'catchall@custom.test',
      '100001@qq.com',
      'alex@outlook.com',
    ]);

    const info = parseListHeaders(raw);
    assert.equal(info.id, 'news.custom.test');
    assert.equal(info.deliveryScan, DELIVERY_SCAN_VERSION);
    assert.deepEqual(info.deliveredTo, addrs);

    const forwarded = Buffer.from(
      [
        'X-Forwarded-To: fwd@alias.test',
        'X-Forwarded-For: origin@custom.test fwd@alias.test',
        'Resent-To: resent@alias.test',
        '',
        'Body',
      ].join('\r\n'),
    );
    assert.deepEqual(parseDeliveryRecipients(forwarded), ['fwd@alias.test', 'origin@custom.test', 'resent@alias.test']);
  });
});

describe('Alias rule matching & add_label validation', () => {
  test('matches To, Cc, and deliveredTo with contains, equals, and regex', () => {
    const m = sampleMsg({
      to: [{ name: 'Primary', address: 'main@example.com' }],
      cc: [{ address: 'cc-alias@example.com' }],
      listInfo: { deliveredTo: ['you+bank@gmail.com', '100001@qq.com'] },
    });

    assert.deepEqual(recipientAddressesOf(m), [
      'main@example.com',
      'cc-alias@example.com',
      'you+bank@gmail.com',
      '100001@qq.com',
    ]);

    assert.equal(
      ruleMatches(
        { accountIds: null, match: 'all', conditions: [{ field: 'to', op: 'contains', value: '+bank@gmail.com' }] },
        { message: m, insight: null },
      ),
      true,
    );
    assert.equal(
      ruleMatches(
        { accountIds: null, match: 'all', conditions: [{ field: 'to', op: 'equals', value: '100001@qq.com' }] },
        { message: m, insight: null },
      ),
      true,
    );
    assert.equal(
      ruleMatches(
        { accountIds: null, match: 'all', conditions: [{ field: 'to', op: 'regex', value: '^.*cc-alias@example\\.com.*$' }] },
        { message: m, insight: null },
      ),
      true,
    );
    assert.equal(
      ruleMatches(
        { accountIds: null, match: 'all', conditions: [{ field: 'to', op: 'equals', value: 'other@qq.com' }] },
        { message: m, insight: null },
      ),
      false,
    );
  });

  test('validates add_label rule action requires labelId', () => {
    const valid = ruleInput.safeParse({
      name: 'QQ Alias Label',
      conditions: [{ field: 'to', op: 'equals', value: '100001@qq.com' }],
      actions: [{ type: 'add_label', labelId: 12 }],
    });
    assert.equal(valid.success, true);

    const missing = ruleInput.safeParse({
      name: 'Bad Label Rule',
      conditions: [{ field: 'to', op: 'contains', value: 'qq.com' }],
      actions: [{ type: 'add_label' }],
    });
    assert.equal(missing.success, false);
  });
});

describe('Resolved mailbox attribution across multi-alias accounts', () => {
  test('resolves QQ/Foxmail, Outlook, and Gmail +tag aliases accurately', () => {
    const qqAccount = {
      email: 'alex@foxmail.com',
      aliases: [{ email: '100001@qq.com' }, { email: 'alex@qq.com' }],
    };
    const outlookAccount = {
      email: '100001@qq.com',
      aliases: [{ email: 'alex@outlook.com' }],
    };
    const gmailAccount = {
      email: 'alexmain@gmail.com',
      aliases: [{ email: 'alexalt@gmail.com' }],
    };

    assert.equal(
      resolveMatchedMailbox(sampleMsg({ listInfo: { deliveredTo: ['100001@qq.com'] } }), qqAccount),
      '100001@qq.com',
    );
    assert.equal(
      resolveMatchedMailbox(sampleMsg({ to: [{ address: 'alex@outlook.com' }] }), outlookAccount),
      'alex@outlook.com',
    );
    assert.equal(
      resolveMatchedMailbox(sampleMsg({ listInfo: { deliveredTo: ['alexmain+billing@gmail.com'] } }), gmailAccount),
      'alexmain+billing@gmail.com',
    );
    assert.equal(
      resolveMatchedMailbox(sampleMsg({ to: [{ address: 'alexalt@gmail.com' }] }), gmailAccount),
      'alexalt@gmail.com',
    );
    // Fallback to primary email when no alias matches
    assert.equal(
      resolveMatchedMailbox(sampleMsg({ to: [{ address: 'other@list.test' }] }), gmailAccount),
      'alexmain@gmail.com',
    );
  });
});

describe('Per-alias folder classification & ACCOUNT_ALIASES config', () => {
  test('classifies Gmail dot variants, forwarded aliases without primary pollution, Sent/Drafts by sender, and Outlook shadow addresses', () => {
    const gmail = {
      email: 'alexmain@gmail.com',
      aliases: [{ email: 'alexalt@gmail.com' }],
    };
    const qq = {
      email: 'sam@foxmail.com',
      aliases: [{ email: '100002@qq.com' }, { email: 'sam@qq.com' }],
    };
    const outlook = {
      email: '100001@qq.com',
      aliases: [{ email: 'alex@outlook.com' }],
    };

    // Gmail dot variant maps to primary
    assert.deepEqual(
      classifyMessageAliases(sampleMsg({ to: [{ address: 'alex.main@gmail.com' }] }), '\\Inbox', gmail),
      ['alexmain@gmail.com'],
    );
    // Forwarded to secondary alias: To has alias, Delivered-To has primary (or reverse) -> no pollution on primary!
    assert.deepEqual(
      classifyMessageAliases(
        sampleMsg({ to: [{ address: 'alexalt@gmail.com' }], listInfo: { deliveredTo: ['alexmain@gmail.com'] } }),
        '\\Inbox',
        gmail,
      ),
      ['alexalt@gmail.com'],
    );
    // Custom domain forwarded via Cloudflare to alias -> assigned via Delivered-To
    assert.deepEqual(
      classifyMessageAliases(
        sampleMsg({ to: [{ address: 'github001@custom.example' }], listInfo: { deliveredTo: ['alexalt@gmail.com'] } }),
        '\\Inbox',
        gmail,
      ),
      ['alexalt@gmail.com'],
    );
    // Once user adds that custom domain to account aliases, it automatically moves into its own group!
    const gmailExpanded = {
      email: 'alexmain@gmail.com',
      aliases: [{ email: 'alexalt@gmail.com' }, { email: 'github001@custom.example' }],
    };
    assert.deepEqual(
      classifyMessageAliases(
        sampleMsg({ to: [{ address: 'github001@custom.example' }], listInfo: { deliveredTo: ['alexalt@gmail.com'] } }),
        '\\Inbox',
        gmailExpanded,
      ),
      ['github001@custom.example'],
    );
    // Sent/Drafts classify strictly by fromAddress
    assert.deepEqual(
      classifyMessageAliases(sampleMsg({ fromAddress: '100002@qq.com', to: [{ address: 'friend@ext.test' }] }), '\\Sent', qq),
      ['100002@qq.com'],
    );
    assert.deepEqual(
      classifyMessageAliases(sampleMsg({ fromAddress: 'sam@qq.com', to: [] }), '\\Drafts', qq),
      ['sam@qq.com'],
    );
    // Outlook opaque address falls back to primary
    assert.deepEqual(
      classifyMessageAliases(sampleMsg({ to: [{ address: 'outlook_7D227487CA0177C2@outlook.com' }] }), '\\Inbox', outlook),
      ['100001@qq.com'],
    );
    // Explicit +tag configured alias keeps its own distinct key
    const plusAcc = {
      email: 'user@gmail.com',
      aliases: [{ email: 'user+bank@gmail.com' }],
    };
    assert.deepEqual(
      classifyMessageAliases(sampleMsg({ to: [{ address: 'user+bank@gmail.com' }] }), '\\Inbox', plusAcc),
      ['user+bank@gmail.com'],
    );
    assert.deepEqual(
      classifyMessageAliases(sampleMsg({ to: [{ address: 'u.ser@gmail.com' }] }), '\\Inbox', plusAcc),
      ['user@gmail.com'],
    );
  });

  test('parses ACCOUNT_ALIASES in both compact and JSON formats', () => {
    const compact = parseEnvAccountAliases('a@gmail.com:b@gmail.com,a@gmail.com,c@domain.com;x@qq.com:y@foxmail.com');
    assert.deepEqual(compact.get('a@gmail.com'), [{ email: 'b@gmail.com' }, { email: 'c@domain.com' }]);
    assert.deepEqual(compact.get('x@qq.com'), [{ email: 'y@foxmail.com' }]);

    const json = parseEnvAccountAliases('{"a@gmail.com":["b@gmail.com",{"email":"c@domain.com","name":"Custom"}]}');
    assert.deepEqual(json.get('a@gmail.com'), [{ email: 'b@gmail.com' }, { email: 'c@domain.com', name: 'Custom' }]);
  });
});
