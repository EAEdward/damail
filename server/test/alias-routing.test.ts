import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { after, describe, test } from 'node:test';

process.env.DATA_DIR = '/tmp/damail-alias-test';

const { parseDeliveryRecipients, parseListHeaders } = await import('../src/lib/list-headers.js');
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
        'Delivered-To: Liliangyu+Shop@gmail.com',
        'X-Original-To: <alias@stalwart.example>',
        'Envelope-To: Liliangyu+Shop@gmail.com, catchall@custom.test',
        'X-QQ-Rcpt: 2690586107@qq.com',
        'Received: from mx.example.com by mail.outlook.com for <liliangyu04@outlook.com>; Thu, 17 Dec 2026 12:00:00 +0000',
        'List-Id: <news.custom.test>',
        '',
        'Body',
      ].join('\r\n'),
    );

    const addrs = parseDeliveryRecipients(raw);
    assert.deepEqual(addrs, [
      'liliangyu+shop@gmail.com',
      'alias@stalwart.example',
      'catchall@custom.test',
      '2690586107@qq.com',
      'liliangyu04@outlook.com',
    ]);

    const info = parseListHeaders(raw);
    assert.equal(info.id, 'news.custom.test');
    assert.deepEqual(info.deliveredTo, addrs);
  });
});

describe('Alias rule matching & add_label validation', () => {
  test('matches To, Cc, and deliveredTo with contains, equals, and regex', () => {
    const m = sampleMsg({
      to: [{ name: 'Primary', address: 'main@example.com' }],
      cc: [{ address: 'cc-alias@example.com' }],
      listInfo: { deliveredTo: ['you+bank@gmail.com', '2690586107@qq.com'] },
    });

    assert.deepEqual(recipientAddressesOf(m), [
      'main@example.com',
      'cc-alias@example.com',
      'you+bank@gmail.com',
      '2690586107@qq.com',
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
        { accountIds: null, match: 'all', conditions: [{ field: 'to', op: 'equals', value: '2690586107@qq.com' }] },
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
      conditions: [{ field: 'to', op: 'equals', value: '2690586107@qq.com' }],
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
      email: 'liliangyu2004@foxmail.com',
      aliases: [{ email: '2690586107@qq.com' }, { email: 'liliangyu2004@qq.com' }],
    };
    const outlookAccount = {
      email: '2690586107@qq.com',
      aliases: [{ email: 'liliangyu04@outlook.com' }],
    };
    const gmailAccount = {
      email: 'liliangyulegend@gmail.com',
      aliases: [{ email: 'liliangyu02@gmail.com' }],
    };

    assert.equal(
      resolveMatchedMailbox(sampleMsg({ listInfo: { deliveredTo: ['2690586107@qq.com'] } }), qqAccount),
      '2690586107@qq.com',
    );
    assert.equal(
      resolveMatchedMailbox(sampleMsg({ to: [{ address: 'liliangyu04@outlook.com' }] }), outlookAccount),
      'liliangyu04@outlook.com',
    );
    assert.equal(
      resolveMatchedMailbox(sampleMsg({ listInfo: { deliveredTo: ['liliangyulegend+billing@gmail.com'] } }), gmailAccount),
      'liliangyulegend+billing@gmail.com',
    );
    assert.equal(
      resolveMatchedMailbox(sampleMsg({ to: [{ address: 'liliangyu02@gmail.com' }] }), gmailAccount),
      'liliangyu02@gmail.com',
    );
    // Fallback to primary email when no alias matches
    assert.equal(
      resolveMatchedMailbox(sampleMsg({ to: [{ address: 'other@list.test' }] }), gmailAccount),
      'liliangyulegend@gmail.com',
    );
  });
});
