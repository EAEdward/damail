import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import type Mail from 'nodemailer/lib/mailer/index.js';
import type { Account } from '../db/schema.js';
import { decryptSecret } from '../lib/crypto.js';
import { fetchVia } from '../services/proxy.js';
import { L } from '../i18n/index.js';

const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

export class CloudMailError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: number,
  ) {
    super(message);
    this.name = 'CloudMailError';
  }
}

export type CloudMailAttachmentMeta = {
  id: number;
  filename: string;
  mimeType: string;
  size: number;
  contentId?: string | null;
  inline: boolean;
  url: string;
};

export type CloudMailMessage = {
  id: number;
  accountId: number;
  type: number;
  from: string;
  fromName?: string;
  to: string;
  toName?: string;
  subject: string;
  time: string;
  unread: boolean;
  deleted: boolean;
  starred?: boolean;
  messageId?: string | null;
  inReplyTo?: string | null;
  recipient?: string[];
  cc?: string[];
  bcc?: string[];
  text?: string;
  html?: string | null;
  attachments?: CloudMailAttachmentMeta[];
};

export type CloudMailState = {
  id: number;
  accountId: number;
  type: number;
  unread: boolean;
  deleted: boolean;
  starred: boolean;
};

export type CloudMailMailbox = {
  accountId: number;
  email: string;
  name?: string;
  oneshot?: boolean;
  total: number;
  unread: number;
};

export type CloudMailHealth = {
  server: string;
  version: string;
  resend?: boolean;
  defaultFrom?: string | null;
  d1?: { ok: boolean; emails?: number; newestId?: number | null; error?: string };
  r2?: boolean;
  kv?: boolean;
  domains?: string[];
};

export function normalizeCloudMailBase(raw: string): string {
  const trimmed = String(raw ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

export function cloudmailApiKey(account: Pick<Account, 'secretEnc'>): string {
  return decryptSecret(account.secretEnc);
}

function combineSignals(timeoutMs: number, external?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!external) return timeout;
  return AbortSignal.any([external, timeout]);
}

export async function cloudmailJson<T>(
  baseUrl: string,
  apiKey: string,
  path: string,
  opts?: { method?: 'GET' | 'POST'; body?: unknown; timeoutMs?: number; signal?: AbortSignal; proxy?: string },
): Promise<T> {
  const base = normalizeCloudMailBase(baseUrl);
  if (!base) throw new CloudMailError(L('CloudMail API 地址为空', 'CloudMail API URL is empty'), 400);
  const method = opts?.method ?? 'POST';
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    'User-Agent': 'DaMail-CloudMail/1.0',
  };
  let body: string | undefined;
  if (method === 'POST') {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts?.body ?? {});
  }
  const res = await fetchVia(opts?.proxy, `${base}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body } : {}),
    signal: combineSignals(opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS, opts?.signal),
  });
  const text = await res.text();
  let parsed: { code?: number; message?: string; data?: T } | null = null;
  try {
    parsed = text ? (JSON.parse(text) as { code?: number; message?: string; data?: T }) : null;
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    throw new CloudMailError(parsed?.message || `HTTP ${res.status}`, res.status, parsed?.code);
  }
  if (parsed && typeof parsed.code === 'number' && parsed.code !== 200) {
    throw new CloudMailError(parsed.message || `CloudMail API error ${parsed.code}`, res.status, parsed.code);
  }
  return (parsed ? parsed.data : undefined) as T;
}

export async function cloudmailDownloadAttachment(
  baseUrl: string,
  apiKey: string,
  attId: number,
  signal?: AbortSignal,
  proxy?: string,
): Promise<Buffer> {
  const base = normalizeCloudMailBase(baseUrl);
  const res = await fetchVia(proxy, `${base}/api/mail/attachment/${attId}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'User-Agent': 'DaMail-CloudMail/1.0',
    },
    signal: combineSignals(60_000, signal),
  });
  if (!res.ok) {
    throw new CloudMailError(`Attachment ${attId} download failed (HTTP ${res.status})`, res.status);
  }
  const contentLen = Number(res.headers.get('content-length') || 0);
  if (contentLen > MAX_ATTACHMENT_BYTES) {
    throw new CloudMailError(`Attachment ${attId} exceeds 15 MB limit`, 413);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_ATTACHMENT_BYTES) {
    throw new CloudMailError(`Attachment ${attId} exceeds 15 MB limit`, 413);
  }
  return buf;
}

export function describeCloudMailError(err: unknown): string {
  if (err instanceof CloudMailError) {
    if (err.status === 401) return L('CloudMail API Key 无效或已禁用', 'Invalid or disabled CloudMail API Key');
    if (err.status === 403) return L('CloudMail API 拒绝访问（权限不足）', 'CloudMail API access denied (forbidden)');
    if (err.status === 404) return L(`CloudMail 接口或资源不存在：${err.message}`, `CloudMail endpoint or resource not found: ${err.message}`);
    if (err.status === 502) return L(`CloudMail 上游发信失败：${err.message}`, `CloudMail upstream send failed: ${err.message}`);
    return err.message;
  }
  const e = err as Error & { name?: string };
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
    return L('连接 CloudMail Worker API 超时', 'Connection to CloudMail Worker API timed out');
  }
  return e?.message || String(err);
}

export async function testCloudMailConnection(baseUrl: string, apiKey: string, proxy?: string) {
  const base = normalizeCloudMailBase(baseUrl);
  if (!base) {
    return { ok: false as const, error: L('请填写 CloudMail API 地址', 'Enter the CloudMail API URL') };
  }
  if (!apiKey.trim()) {
    return { ok: false as const, error: L('请填写 API Key', 'Enter the API Key') };
  }
  try {
    const health = await cloudmailJson<CloudMailHealth>(base, apiKey, '/api/mail/health', { method: 'GET', timeoutMs: 15_000, proxy });
    const mailboxes = await cloudmailJson<{ total: number; domains?: string[]; list?: CloudMailMailbox[] }>(
      base,
      apiKey,
      '/api/mailbox/list',
      { method: 'POST', body: {}, timeoutMs: 15_000, proxy },
    );
    return {
      ok: true as const,
      cloudmail: true as const,
      version: health?.version ?? 'unknown',
      emails: health?.d1?.emails ?? 0,
      mailboxes: mailboxes?.total ?? 0,
      domains: mailboxes?.domains ?? health?.domains ?? [],
      folders: [{ path: 'INBOX' }, { path: 'Sent' }, { path: 'Trash' }],
      idle: false,
      condstore: false,
    };
  } catch (err) {
    return { ok: false as const, error: describeCloudMailError(err) };
  }
}

export function parseCloudMailTime(raw: string | null | undefined): Date {
  const s = String(raw ?? '').trim();
  if (!s) return new Date();
  // CloudMail D1 stores timestamps in Beijing time (`YYYY-MM-DD HH:mm:ss`)
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s) ? `${s.replace(' ', 'T')}+08:00` : s;
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

/** 将 CloudMail 结构化邮件 + 下载后的附件 Buffer 合成标准 RFC 5322 `.eml` */
export async function synthesizeCloudMailEml(
  mail: CloudMailMessage,
  downloadedAttachments: Array<{ meta: CloudMailAttachmentMeta; content: Buffer }>,
): Promise<{ source: Buffer; date: Date }> {
  const date = parseCloudMailTime(mail.time);
  const fromAddr = mail.from?.trim();
  const from = fromAddr ? (mail.fromName?.trim() ? { name: mail.fromName.trim(), address: fromAddr } : fromAddr) : undefined;
  const toList = mail.recipient?.length ? mail.recipient.filter(Boolean) : mail.to?.trim() ? [mail.to.trim()] : [];
  const ccList = (mail.cc ?? []).filter(Boolean);
  const bccList = (mail.bcc ?? []).filter(Boolean);
  const rawMsgId = mail.messageId?.trim();
  const messageId = rawMsgId
    ? rawMsgId.startsWith('<') && rawMsgId.endsWith('>')
      ? rawMsgId
      : `<${rawMsgId}>`
    : `<cloudmail-${mail.id}@cloudmail.local>`;
  const rawInReplyTo = mail.inReplyTo?.trim();
  const inReplyTo = rawInReplyTo
    ? rawInReplyTo.startsWith('<') && rawInReplyTo.endsWith('>')
      ? rawInReplyTo
      : `<${rawInReplyTo}>`
    : undefined;

  const headers: Record<string, string> = {
    'X-CloudMail-Id': String(mail.id),
  };
  if (mail.type === 0 && mail.to?.trim()) {
    headers['Delivered-To'] = mail.to.trim().toLowerCase();
  }

  const attachments: NonNullable<Mail.Options['attachments']> = downloadedAttachments.map(({ meta, content }) => {
    const cid = meta.contentId ? meta.contentId.replace(/^<|>$/g, '') : undefined;
    return {
      filename: meta.filename || `attachment-${meta.id}`,
      contentType: meta.mimeType || 'application/octet-stream',
      content,
      contentDisposition: meta.inline ? 'inline' : 'attachment',
      ...(cid ? { cid } : {}),
    };
  });

  const opts: Mail.Options = {
    ...(from ? { from } : {}),
    ...(toList.length ? { to: toList } : {}),
    ...(ccList.length ? { cc: ccList } : {}),
    ...(bccList.length ? { bcc: bccList } : {}),
    subject: mail.subject || '',
    date,
    messageId,
    ...(inReplyTo ? { inReplyTo, references: inReplyTo } : {}),
    ...(mail.text ? { text: mail.text } : {}),
    ...(mail.html ? { html: mail.html } : {}),
    headers,
    ...(attachments.length ? { attachments } : {}),
  };

  const source = await new MailComposer(opts).compile().build();
  return { source, date };
}
