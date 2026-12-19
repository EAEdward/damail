import { and, eq, inArray } from 'drizzle-orm';
import { pollIntervalMsOf } from '../config.js';
import { db } from '../db/index.js';
import { accounts, folders, messages, type Account, type Folder } from '../db/schema.js';
import { bus, newMessagesEvent } from '../lib/events.js';
import { isMessageDataError } from '../lib/db-errors.js';
import { applyScannedAliases, scheduleAutoAliasPrune } from '../services/alias-discovery.js';
import { ingestMessage } from '../services/ingest.js';
import { isRecentMessage, onNewMessage } from '../services/pipeline.js';
import { proxyUrlById } from '../services/proxy.js';
import {
  cloudmailApiKey,
  cloudmailDownloadAttachment,
  cloudmailJson,
  describeCloudMailError,
  synthesizeCloudMailEml,
  type CloudMailAttachmentMeta,
  type CloudMailMessage,
  type CloudMailState,
} from './cloudmail.js';
import { refreshUnread, StatusReporter } from './status.js';

const INBOX_POLL_MS = 30_000;
const PAGE_SIZE = 100;
const MAX_STATES_LIMIT = 5000;

type SyncKind = 'none' | 'inbox' | 'all';
const rank: Record<SyncKind, number> = { none: 0, inbox: 1, all: 2 };

type VirtualFolders = { inbox: Folder; sent: Folder; trash: Folder };

function mailFlags(unread: boolean, starred: boolean, answered = false): string[] {
  const flags: string[] = [];
  if (!unread) flags.push('\\Seen');
  if (starred) flags.push('\\Flagged');
  if (answered) flags.push('\\Answered');
  return flags;
}

function filterEmailOf(account: Account): string | null {
  const raw = account.username?.trim();
  if (!raw || raw === '*') return null;
  return raw;
}

/**
 * CloudMail Worker API 同步 worker，对外接口与 AccountWorker / GraphWorker 一致：
 * - 维护 INBOX / Sent / Trash 三个虚拟目录
 * - 按 `since` (email_id) 增量拉取新邮件，通过 MailComposer 合成标准 `.eml` 后走统一入库管线
 * - 定期调用 `/api/mail/states` 轻量对账外部已读/星标/软删/恢复/硬删变更
 */
export class CloudMailWorker {
  private abort = new AbortController();
  private pending: SyncKind = 'none';
  private draining: Promise<void> | null = null;
  private timers: NodeJS.Timeout[] = [];
  private running = false;
  private lastError = '';
  private status: StatusReporter;

  constructor(readonly accountId: number) {
    this.status = new StatusReporter(accountId);
  }

  start() {
    void this.begin();
  }

  async stop() {
    this.abort.abort();
    this.running = false;
    this.clearTimers();
    await this.draining;
  }

  private clearTimers() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  requestSync(kind: Exclude<SyncKind, 'none'>) {
    if (rank[kind] > rank[this.pending]) this.pending = kind;
    if (!this.draining && this.running) {
      this.draining = this.drain().finally(() => {
        this.draining = null;
      });
    }
  }

  private async begin() {
    const account = await db.query.accounts.findFirst({ where: eq(accounts.id, this.accountId) });
    if (!account || !account.enabled) {
      if (account) await this.status.set('disabled');
      return;
    }
    if (this.abort.signal.aborted) return;
    await this.status.set('connecting');
    if (this.abort.signal.aborted) return;
    this.running = true;
    this.timers.push(setInterval(() => this.requestSync('inbox'), INBOX_POLL_MS));
    this.timers.push(setInterval(() => this.requestSync('all'), pollIntervalMsOf(account)));
    this.requestSync('all');
  }

  private async drain() {
    while (this.pending !== 'none' && this.running) {
      const kind = this.pending;
      this.pending = 'none';
      try {
        const account = await db.query.accounts.findFirst({ where: eq(accounts.id, this.accountId) });
        if (!account) return;
        if (kind === 'all' || this.status.last !== 'idle') await this.status.set('syncing');
        await this.syncOnce(account);
        if (this.abort.signal.aborted) return;
        if (kind === 'all' || this.status.last !== 'idle') await this.status.set('idle');
        this.lastError = '';
      } catch (err) {
        if (this.abort.signal.aborted) return;
        const message = describeCloudMailError(err);
        if (message !== this.lastError) {
          console.warn(`[cloudmail] 账户 ${this.accountId} 同步失败：${message}`);
          this.lastError = message;
        }
        await this.status.set('error', message);
      }
    }
  }

  async ensureFolders(): Promise<VirtualFolders> {
    const specs: Array<{ path: string; name: string; specialUse: string; remoteId: string }> = [
      { path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox', remoteId: 'inbox' },
      { path: 'Sent', name: 'Sent', specialUse: '\\Sent', remoteId: 'sent' },
      { path: 'Trash', name: 'Trash', specialUse: '\\Trash', remoteId: 'trash' },
    ];
    const existing = await db.select().from(folders).where(eq(folders.accountId, this.accountId));
    const byRemote = new Map(existing.map((f) => [f.remoteId ?? f.path.toLowerCase(), f]));
    const resolved: Partial<VirtualFolders> = {};

    for (const s of specs) {
      let row = byRemote.get(s.remoteId) ?? existing.find((f) => f.specialUse === s.specialUse || f.path.toUpperCase() === s.path.toUpperCase());
      if (!row) {
        const [inserted] = await db
          .insert(folders)
          .values({
            accountId: this.accountId,
            path: s.path,
            name: s.name,
            specialUse: s.specialUse,
            remoteId: s.remoteId,
            syncEnabled: true,
          })
          .returning();
        row = inserted!;
      } else if (!row.syncEnabled || row.remoteId !== s.remoteId || row.specialUse !== s.specialUse) {
        const [updated] = await db
          .update(folders)
          .set({ syncEnabled: true, remoteId: s.remoteId, specialUse: s.specialUse })
          .where(eq(folders.id, row.id))
          .returning();
        row = updated!;
      }
      resolved[s.remoteId as keyof VirtualFolders] = row;
    }

    return resolved as VirtualFolders;
  }

  async syncOnce(account: Account) {
    const vf = await this.ensureFolders();
    const apiKey = cloudmailApiKey(account);
    const filterEmail = filterEmailOf(account);
    const proxy = await proxyUrlById(account.proxyId);

    await this.syncNewMessages(account, apiKey, vf, filterEmail, proxy);
    if (this.abort.signal.aborted) return;
    await this.reconcileStates(account, apiKey, vf, filterEmail, proxy);
  }

  private async syncNewMessages(account: Account, apiKey: string, vf: VirtualFolders, filterEmail: string | null, proxy?: string) {
    let sinceId = vf.inbox.lastUid;
    const isInitial = sinceId === 0;
    const touched = new Set<number>();
    const newInbox: Array<{ id: number; date: Date; threadId: string; sender: string; subject: string; seen: boolean }> = [];

    for (;;) {
      if (this.abort.signal.aborted) return;
      const prevSince = sinceId;
      const body: Record<string, unknown> = {
        since: sinceId,
        order: 'asc',
        size: PAGE_SIZE,
        includeDeleted: true,
        full: true,
        withAttachments: true,
        ...(filterEmail ? { email: filterEmail } : {}),
        ...(isInitial && account.syncSinceDays > 0 ? { days: account.syncSinceDays } : {}),
      };

      const page = await cloudmailJson<{ total: number; list: CloudMailMessage[] }>(
        account.imapHost,
        apiKey,
        '/api/mail/list',
        { method: 'POST', body, signal: this.abort.signal, proxy },
      );
      const list = page?.list ?? [];
      if (!list.length) break;

      for (const mail of list) {
        if (this.abort.signal.aborted) return;
        const downloaded: Array<{ meta: CloudMailAttachmentMeta; content: Buffer }> = [];
        for (const att of mail.attachments ?? []) {
          try {
            const content = await cloudmailDownloadAttachment(account.imapHost, apiKey, att.id, this.abort.signal, proxy);
            downloaded.push({ meta: att, content });
          } catch (err) {
            console.warn(`[cloudmail] 账户 ${this.accountId} 附件 ${att.id} 下载失败：${describeCloudMailError(err)}`);
          }
        }

        const target = mail.deleted ? vf.trash : mail.type === 1 ? vf.sent : vf.inbox;
        const flags = mailFlags(Boolean(mail.unread), Boolean(mail.starred));
        try {
          const { source, date } = await synthesizeCloudMailEml(mail, downloaded);
          const res = await ingestMessage({
            accountId: this.accountId,
            folderId: target.id,
            uid: mail.id,
            remoteId: String(mail.id),
            source,
            flags,
            internalDate: date,
          });
          if (res.inserted) {
            touched.add(target.id);
            if (!isInitial && target.id === vf.inbox.id) {
              newInbox.push({
                id: res.id,
                date: res.date,
                threadId: res.threadId,
                sender: res.sender,
                subject: res.subject,
                seen: res.seen,
              });
            }
          }
        } catch (err) {
          if (isMessageDataError(err)) {
            console.warn(`[cloudmail] 账户 ${this.accountId} 跳过异常邮件 ${mail.id}: ${(err as Error).message}`);
          } else {
            throw err;
          }
        }
        sinceId = Math.max(sinceId, mail.id);
      }

      await db.update(folders).set({ lastUid: sinceId, lastSyncAt: new Date() }).where(eq(folders.id, vf.inbox.id));
      if (list.length < PAGE_SIZE || sinceId <= prevSince) break;
    }

    const now = new Date();
    await db
      .update(folders)
      .set({ lastSyncAt: now })
      .where(inArray(folders.id, [vf.inbox.id, vf.sent.id, vf.trash.id]));

    if (touched.size) {
      await applyScannedAliases(this.accountId).catch((err) =>
        console.warn(`[cloudmail] 账户 ${this.accountId} 同步后自动扫描别名失败：${(err as Error).message}`),
      );
      await refreshUnread([...touched]);
      for (const folderId of touched) {
        bus.publish({ type: 'messages.updated', accountId: this.accountId, folderId });
      }
      if (newInbox.length) {
        const incoming = newInbox.filter((m) => !m.seen && isRecentMessage(m.date));
        bus.publish(newMessagesEvent('cloudmail', vf.inbox, newInbox.length, incoming));
        for (const m of newInbox) {
          await onNewMessage(m.id, m.date);
        }
      }
    }
  }

  private async reconcileStates(account: Account, apiKey: string, vf: VirtualFolders, filterEmail: string | null, proxy?: string) {
    const res = await cloudmailJson<{ total: number; maxId: number; list: CloudMailState[] }>(
      account.imapHost,
      apiKey,
      '/api/mail/states',
      {
        method: 'POST',
        body: { limit: MAX_STATES_LIMIT, includeDeleted: true, ...(filterEmail ? { email: filterEmail } : {}) },
        signal: this.abort.signal,
        proxy,
      },
    );
    const remoteList = res?.list ?? [];
    const remoteMap = new Map(remoteList.map((s) => [s.id, s]));
    const isFullSnapshot = (res?.total ?? 0) < MAX_STATES_LIMIT;

    const localRows = await db
      .select({
        id: messages.id,
        folderId: messages.folderId,
        uid: messages.uid,
        remoteId: messages.remoteId,
        seen: messages.seen,
        flagged: messages.flagged,
        answered: messages.answered,
      })
      .from(messages)
      .where(eq(messages.accountId, this.accountId));

    const touched = new Set<number>();
    const toDeleteIds: number[] = [];

    for (const row of localRows) {
      const emailId = Number(row.remoteId || row.uid);
      if (!Number.isFinite(emailId) || emailId <= 0) continue;
      const state = remoteMap.get(emailId);
      if (!state) {
        if (isFullSnapshot) {
          toDeleteIds.push(row.id);
          touched.add(row.folderId);
        }
        continue;
      }

      const targetFolderId = state.deleted ? vf.trash.id : state.type === 1 ? vf.sent.id : vf.inbox.id;
      const nextSeen = !state.unread;
      const nextFlagged = Boolean(state.starred);

      if (targetFolderId !== row.folderId || nextSeen !== row.seen || nextFlagged !== row.flagged) {
        const nextFlags = mailFlags(state.unread, nextFlagged, row.answered);
        await db
          .update(messages)
          .set({ folderId: targetFolderId, seen: nextSeen, flagged: nextFlagged, flags: nextFlags })
          .where(and(eq(messages.id, row.id), eq(messages.accountId, this.accountId)));
        touched.add(row.folderId).add(targetFolderId);
      }
    }

    if (toDeleteIds.length) {
      await db.delete(messages).where(and(eq(messages.accountId, this.accountId), inArray(messages.id, toDeleteIds)));
      scheduleAutoAliasPrune(this.accountId);
    }

    if (touched.size) {
      await refreshUnread([...touched]);
      for (const folderId of touched) {
        bus.publish({ type: 'messages.updated', accountId: this.accountId, folderId });
      }
    }
  }
}
