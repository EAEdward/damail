import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { convert as htmlToText } from 'html-to-text';
import { simpleParser, type AddressObject, type ParsedMail } from 'mailparser';
import { config } from '../config.js';
import { db } from '../db/index.js';
import { messages, threadAliases, type Address, type AttachmentMeta, type Message } from '../db/schema.js';
import { sha256 } from '../lib/crypto.js';
import { withBodyUnsubscribe } from '../lib/body-unsubscribe.js';
import { parseListHeaders } from '../lib/list-headers.js';
import { stripNul } from '../lib/strip-nul.js';
import { ActionError } from './actions.js';
import { scheduleAutoAliasCheck } from './alias-discovery.js';
import { markRawInUse } from './raw-gc.js';
import { L } from '../i18n/index.js';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type IncomingMessage = {
  accountId: number;
  folderId: number;
  uid: number;
  /** Graph 账户的邮件 ID */
  remoteId?: string;
  source: Buffer;
  flags: Set<string> | string[];
  internalDate?: Date | string;
  size?: number;
  truncated?: boolean;
  gmThreadId?: string;
};

const parseOptions = { skipTextToHtml: true, skipImageLinks: true, keepCidLinks: true } as const;

export async function parseRaw(source: Buffer): Promise<ParsedMail> {
  return simpleParser(source, parseOptions);
}

export async function readRaw(rawPath: string): Promise<Buffer> {
  return readFile(path.join(config.rawDir, rawPath));
}

async function storeRaw(accountId: number, source: Buffer): Promise<string> {
  const hash = sha256(source);
  const rel = path.join(String(accountId), hash.slice(0, 2), `${hash}.eml`);
  const abs = path.join(config.rawDir, rel);
  // 告诉清理任务这个文件正在使用：入库事务提交前数据库里还查不到引用
  markRawInUse(rel);
  if (existsSync(abs)) {
    // 复用已有文件时刷新修改时间，清理任务按修改时间留宽限期
    const now = new Date();
    try {
      await utimes(abs, now, now);
      return rel;
    } catch {
      // 刚好被删掉了，下面重新写入
    }
  }
  await mkdir(path.dirname(abs), { recursive: true });
  await writeFile(abs, source);
  return rel;
}

function flattenAddresses(input: AddressObject | AddressObject[] | undefined): Address[] {
  if (!input) return [];
  const out: Address[] = [];
  for (const obj of Array.isArray(input) ? input : [input]) {
    for (const v of obj.value) {
      if (v.group) for (const g of v.group) out.push({ name: g.name || undefined, address: g.address });
      else out.push({ name: v.name || undefined, address: v.address });
    }
  }
  return out;
}

function normalizeRefs(value: string | string[] | undefined): string[] {
  if (!value) return [];
  const list = Array.isArray(value) ? value : value.split(/\s+/);
  return [...new Set(list.map((s) => s.trim()).filter(Boolean))];
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function messageBody(parsed: ParsedMail | null) {
  const html = parsed?.html || null;
  let text = parsed?.text ?? null;
  if (!text && html) text = htmlToText(html, { wordwrap: false, selectors: [{ selector: 'img', format: 'skip' }] });
  const attachments: AttachmentMeta[] = (parsed?.attachments ?? []).map((a, index) => {
    const cid = a.contentId ? a.contentId.replace(/^<|>$/g, '') : null;
    return {
      index,
      filename: a.filename ?? null,
      contentType: a.contentType,
      size: a.size,
      cid,
      inline: Boolean(cid && (a.contentDisposition === 'inline' || a.related)),
    };
  });
  return { html, text, attachments };
}

/** 按需补齐预览，只更新正文和附件；保留邮件 ID、会话、标记和已有分析。 */
export async function restoreMessageContent(message: Message, source: Buffer): Promise<Message> {
  const parsed = await parseRaw(source);
  // 入库时 Message-ID 去掉了 NUL，比较时要按同样的规则处理
  if (message.messageId && stripNul(parsed.messageId ?? null) !== message.messageId)
    throw new ActionError(L('原始邮件标识已变化，请重新同步', 'The original Message-ID changed; sync the mailbox again'), 409);
  const { html, text, attachments } = messageBody(parsed);
  const rawPath = await storeRaw(message.accountId, source);
  const listInfo = withBodyUnsubscribe(parseListHeaders(source), {
    subject: message.subject,
    inReplyTo: message.inReplyTo,
    htmlBody: html,
    textBody: text,
  });
  const searchText = [
    message.subject,
    message.fromName,
    message.fromAddress,
    ...[...message.to, ...message.cc].flatMap((a) => [a.name, a.address]),
    ...(listInfo.deliveredTo ?? []),
    attachments.map((a) => a.filename).join(' '),
    text,
  ].filter(Boolean).join('\n').slice(0, 30000);
  const [updated] = await db
    .update(messages)
    .set(stripNul({
      textBody: text,
      htmlBody: html,
      snippet: collapse(text ?? '').slice(0, 200),
      attachments,
      hasAttachments: attachments.some((a) => !a.inline),
      searchText,
      rawPath,
      size: source.length,
      truncated: false,
      listInfo,
    }))
    .where(and(eq(messages.id, message.id), eq(messages.folderId, message.folderId), eq(messages.uid, message.uid)))
    .returning();
  if (!updated) throw new ActionError(L('邮件已移动或删除，请刷新后重试', 'The message was moved or deleted; refresh and retry'), 404);
  return updated;
}

/**
 * 归并会话：Gmail 直接用服务器给的 X-GM-THRID；
 * 其他服务商按 Message-ID / In-Reply-To / References 关联，必要时合并已有会话。
 */
async function resolveThreadId(tx: Tx, accountId: number, messageId: string | null, refs: string[], gmThreadId?: string): Promise<string> {
  if (gmThreadId) return `gm:${accountId}:${gmThreadId}`;
  const conds = [];
  if (refs.length) {
    conds.push(sql`${messages.messageId} = ANY(${sql.param(refs)}::text[])`);
    // 同一事项的通知可能都只引用一个未投递或未同步的根邮件。仅匹配完整标识，忽略占位符。
    const shared = refs.filter((ref) => /^<[^<>@\s]+@[^<>@\s]+>$/.test(ref));
    if (shared.length) conds.push(sql`${messages.references} && ${sql.param(shared)}::text[]`);
  }
  if (messageId) {
    conds.push(sql`${messages.references} @> ARRAY[${messageId}]::text[]`);
    conds.push(sql`${messages.messageId} = ${messageId}`);
  }
  if (!conds.length) return randomUUID();

  // 同一邮箱的多个文件夹可能并发入库。先等前一封提交，再检查是否已经有共同引用。
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('damail:thread'), ${accountId}::int)`);
  const rows = await tx
    .selectDistinct({ threadId: messages.threadId })
    .from(messages)
    .where(and(eq(messages.accountId, accountId), sql`${messages.threadId} NOT LIKE 'gm:%'`, sql`(${sql.join(conds, sql` OR `)})`));
  if (!rows.length) return randomUUID();

  const [chosen, ...others] = rows.map((r) => r.threadId).sort();
  if (others.length) {
    await tx
      .update(threadAliases)
      .set({ threadId: chosen })
      .where(and(eq(threadAliases.accountId, accountId), inArray(threadAliases.threadId, others)));
    await tx.insert(threadAliases).values(others.map((oldId) => ({ accountId, oldId, threadId: chosen! })));
    // 回复草稿可以改用其他邮箱发件，仍须跟随原邮件的会话。
    await tx.execute(sql`
      UPDATE drafts d SET thread_id = ${chosen}
      WHERE d.thread_id = ANY(${sql.param(others)}::text[]) AND (
        d.account_id = ${accountId} OR EXISTS (
          SELECT 1 FROM messages m WHERE m.id = d.source_message_id AND m.account_id = ${accountId} AND m.thread_id = d.thread_id
        )
      )
    `);
    await tx
      .update(messages)
      .set({ threadId: chosen })
      .where(and(eq(messages.accountId, accountId), inArray(messages.threadId, others)));
  }
  return chosen!;
}

/** 返回本地邮件 ID；inserted 为 false 表示已存在（只更新了标记） */
export async function ingestMessage(input: IncomingMessage) {
  const flags = [...input.flags];
  const rawPath = await storeRaw(input.accountId, input.source);

  let parsed: ParsedMail | null = null;
  try {
    parsed = await parseRaw(input.source);
  } catch (err) {
    console.warn(`[ingest] 解析失败 account=${input.accountId} uid=${input.uid}:`, (err as Error).message);
  }

  const { html, text, attachments } = messageBody(parsed);

  const from = flattenAddresses(parsed?.from)[0];
  const to = flattenAddresses(parsed?.to);
  const cc = flattenAddresses(parsed?.cc);
  const replyTo = flattenAddresses(parsed?.replyTo);
  const subject = parsed?.subject ?? (parsed ? '' : '(无法解析的邮件)');
  // 这几个字段在归并会话时就会作为查询参数，先去掉 NUL；其余字段在入库前统一处理
  const messageId = stripNul(parsed?.messageId ?? null);
  const inReplyTo = stripNul(parsed?.inReplyTo ?? null);
  const refs = stripNul(normalizeRefs(parsed?.references));
  if (inReplyTo && !refs.includes(inReplyTo)) refs.push(inReplyTo);

  const date = parsed?.date ?? (input.internalDate ? new Date(input.internalDate) : new Date());
  const snippet = collapse(text ?? '').slice(0, 200);
  const listInfo = withBodyUnsubscribe(parseListHeaders(input.source), { subject, inReplyTo, htmlBody: html, textBody: text });
  const searchText = [
    subject,
    from?.name,
    from?.address,
    ...[...to, ...cc].flatMap((a) => [a.name, a.address]),
    ...(listInfo.deliveredTo ?? []),
    attachments.map((a) => a.filename).join(' '),
    text,
  ]
    .filter(Boolean)
    .join('\n')
    .slice(0, 30000);

  const result = await db.transaction(async (tx) => {
    const threadId = await resolveThreadId(tx, input.accountId, messageId, refs, input.gmThreadId);
    const values = stripNul({
      accountId: input.accountId,
      folderId: input.folderId,
      uid: input.uid,
      remoteId: input.remoteId ?? null,
      messageId,
      threadId,
      inReplyTo,
      references: refs,
      subject,
      fromName: from?.name ?? null,
      fromAddress: from?.address?.toLowerCase() ?? null,
      to,
      cc,
      replyTo,
      date,
      snippet,
      textBody: text,
      htmlBody: html,
      attachments,
      hasAttachments: attachments.some((a) => !a.inline),
      flags,
      seen: flags.includes('\\Seen'),
      flagged: flags.includes('\\Flagged'),
      answered: flags.includes('\\Answered'),
      size: input.size ?? input.source.length,
      truncated: input.truncated ?? false,
      rawPath,
      listInfo,
      searchText,
    });
    const [row] = await tx
      .insert(messages)
      .values(values)
      .onConflictDoUpdate({
        target: [messages.folderId, messages.uid],
        set: { flags: values.flags, seen: values.seen, flagged: values.flagged, answered: values.answered },
      })
      // xmax = 0 说明这一行是新插入的，而不是冲突后更新的
      .returning({ id: messages.id, inserted: sql<boolean>`(xmax = 0)` });
    return { ...row!, date, seen: values.seen, threadId, sender: values.fromName?.trim() || values.fromAddress || '', subject: values.subject };
  });
  if (result.inserted && (listInfo.deliveredTo?.length || from?.address)) {
    scheduleAutoAliasCheck(input.accountId);
  }
  return result;
}
