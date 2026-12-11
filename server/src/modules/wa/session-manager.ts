import fs from 'node:fs';
import path from 'node:path';
import type { WaAccountDTO, WaStatusDTO } from '@mb/shared';
import { config } from '../../config.js';
import { logger } from '../../logger.js';
import { prisma } from '../../db.js';
import { emitAdmin, emitStaff } from '../../realtime.js';
import { BaileysProvider } from './baileys.provider.js';
import { InboundPipeline, type HistoryPayload } from './inbound-pipeline.js';
import { SendQueue } from './send-queue.js';
import type { WhatsAppProvider } from './provider.js';

/** Everything that runs for one linked WhatsApp number. */
interface Session {
  accountId: string;
  provider: WhatsAppProvider;
  pipeline: InboundPipeline;
  sendQueue: SendQueue;
  /** Shown on the Connection page when we refused a pairing. */
  error: string | null;
  /** History is still arriving after connecting — the UI keeps its loader up. */
  syncing: boolean;
  syncProgress: number | null;
  /** History chunks are ingested one at a time, in arrival order. */
  historyChain: Promise<void>;
  pendingChunks: number;
  syncTimer: ReturnType<typeof setTimeout> | null;
}

/** How long to wait for the first history chunk after connecting. */
const SYNC_FIRST_CHUNK_MS = 8_000;
/** Quiet time after the last chunk before we call the sync finished. */
const SYNC_IDLE_MS = 15_000;

/**
 * Owns every linked WhatsApp number (one WaAccount row each): provider
 * lifecycle, DB status mirroring, and wiring provider events into the
 * account's pipeline. Accounts are fully independent of each other.
 */
class SessionManager {
  private sessions = new Map<string, Session>();

  async init() {
    const accounts = await prisma.waAccount.findMany({ orderBy: { createdAt: 'asc' } });
    if (accounts.length === 0) {
      logger.warn('no wa_account row — run the seed first');
      return;
    }
    for (const account of accounts) await this.startSession(account);
  }

  private async startSession(account: { id: string; authDir: string }) {
    const provider = new BaileysProvider(account.id, account.authDir);
    const session: Session = {
      accountId: account.id,
      provider,
      pipeline: new InboundPipeline(account.id, provider),
      sendQueue: new SendQueue(provider),
      error: null,
      syncing: false,
      syncProgress: null,
      historyChain: Promise.resolve(),
      pendingChunks: 0,
      syncTimer: null,
    };
    this.sessions.set(account.id, session);
    const { pipeline } = session;

    provider.events.on('status', (status: WaStatusDTO) => void this.onStatus(session, status));
    provider.events.on('message', (msg, opts) => void pipeline.handleMessage(msg, opts));
    provider.events.on('history', (payload: HistoryPayload) => this.onHistory(session, payload));
    provider.events.on('message-status', (updates) => void pipeline.handleStatusUpdates(updates));
    provider.events.on('contact-update', (u) => void pipeline.handleContactUpdate(u));
    provider.events.on('lid-mapping', (pairs) => void pipeline.handleLidMappings(pairs));

    // Auto-connect if we already have credentials from a previous pairing
    const credsFile = path.join(config.dataDir, account.authDir, 'creds.json');
    if (fs.existsSync(credsFile)) {
      logger.info({ accountId: account.id }, 'existing WhatsApp credentials found — auto-connecting');
      void provider.start();
    } else {
      await prisma.waAccount.update({ where: { id: account.id }, data: { status: 'disconnected' } });
    }
  }

  private async onStatus(session: Session, status: WaStatusDTO) {
    if (status.status === 'connected') {
      // The same phone scanned under a second account would duplicate every
      // chat — refuse it and unlink this account again.
      const dup = status.phoneNumber
        ? await prisma.waAccount.findFirst({
            where: { id: { not: session.accountId }, phoneNumber: status.phoneNumber },
            select: { name: true },
          })
        : null;
      if (dup) {
        logger.warn({ accountId: session.accountId, phone: status.phoneNumber }, 'phone already linked to another account');
        session.error = `+${status.phoneNumber} is already linked as "${dup.name}". Scan a different phone.`;
        await session.provider.logout();
        return;
      }
      session.error = null;
      // Already syncing means this is a repeated 'connected' event, not a new connection
      if (!session.syncing) this.beginSync(session);
      void session.pipeline.repairLidChats().catch((err) => logger.error({ err }, 'LID repair failed'));
    } else {
      this.cancelSync(session);
    }
    await this.persistStatus(session.accountId, status);
    const full = { ...status, error: session.error, syncing: session.syncing, syncProgress: session.syncProgress };
    // QR only goes to admins; general status to everyone
    emitStaff('wa:status', { ...full, qrDataUrl: null });
    if (full.qrDataUrl) emitAdmin('wa:status', full);
  }

  /** Tell everyone the current status (sync progress changes). */
  private broadcast(session: Session) {
    emitStaff('wa:status', { ...this.getStatus(session.accountId), qrDataUrl: null });
  }

  private beginSync(session: Session) {
    session.syncing = true;
    session.syncProgress = null;
    this.armSyncTimer(session, SYNC_FIRST_CHUNK_MS);
  }

  private cancelSync(session: Session) {
    if (session.syncTimer) clearTimeout(session.syncTimer);
    session.syncTimer = null;
    session.syncing = false;
    session.syncProgress = null;
  }

  /** Finish the sync after `ms` of quiet, once every chunk is ingested. */
  private armSyncTimer(session: Session, ms: number) {
    if (session.syncTimer) clearTimeout(session.syncTimer);
    session.syncTimer = setTimeout(() => {
      session.syncTimer = null;
      if (session.pendingChunks > 0 || !session.syncing) return;
      session.syncing = false;
      session.syncProgress = null;
      logger.info({ accountId: session.accountId }, 'history sync finished');
      this.broadcast(session);
    }, ms);
  }

  private onHistory(session: Session, payload: HistoryPayload) {
    if (session.syncTimer) clearTimeout(session.syncTimer);
    session.syncTimer = null;
    session.pendingChunks += 1;
    const wasSyncing = session.syncing;
    session.syncing = true;
    if (typeof payload.progress === 'number') session.syncProgress = payload.progress;
    if (!wasSyncing || typeof payload.progress === 'number') this.broadcast(session);

    session.historyChain = session.historyChain
      .then(() => session.pipeline.handleHistory(payload))
      .catch((err) => logger.error({ err }, 'history sync chunk failed'))
      .finally(() => {
        session.pendingChunks -= 1;
        if (session.pendingChunks > 0) return;
        // WhatsApp said it's done — finish as soon as the last chunk is stored
        this.armSyncTimer(session, session.syncProgress === 100 ? 500 : SYNC_IDLE_MS);
      });
  }

  private async persistStatus(accountId: string, status: WaStatusDTO) {
    try {
      await prisma.waAccount.update({
        where: { id: accountId },
        data: {
          status: status.status,
          ...(status.status === 'connected'
            ? { lastConnectedAt: new Date(), phoneNumber: status.phoneNumber ?? undefined }
            : {}),
        },
      });
    } catch (err) {
      logger.error({ err }, 'failed to persist wa status');
    }
  }

  private get(accountId: string): Session {
    const s = this.sessions.get(accountId);
    if (!s) throw new Error('whatsapp account not found');
    return s;
  }

  /** Fetch a message's media from WhatsApp if it isn't stored yet. */
  ensureMedia(accountId: string, messageId: string): Promise<void> {
    return this.get(accountId).pipeline.ensureMedia(messageId);
  }

  /** The send queue for the number a chat belongs to. */
  sendQueueFor(accountId: string): SendQueue {
    return this.get(accountId).sendQueue;
  }

  getStatus(accountId: string): WaStatusDTO {
    const s = this.get(accountId);
    return { ...s.provider.getStatus(), error: s.error, syncing: s.syncing, syncProgress: s.syncProgress };
  }

  /** All linked numbers in creation order, with live status and unread counts. */
  async listAccounts(): Promise<WaAccountDTO[]> {
    const [accounts, unread] = await Promise.all([
      prisma.waAccount.findMany({ orderBy: { createdAt: 'asc' } }),
      prisma.chat.groupBy({
        by: ['waAccountId'],
        where: {
          archived: false,
          unreadCount: { gt: 0 },
          NOT: [{ jid: { endsWith: '@newsletter' } }, { jid: { endsWith: '@broadcast' } }],
        },
        _count: { _all: true },
      }),
    ]);
    const unreadBy = new Map(unread.map((u) => [u.waAccountId, u._count._all]));
    return accounts.map((a) => {
      const live = this.sessions.get(a.id);
      const status = live ? this.getStatus(a.id) : { accountId: a.id, status: a.status };
      return {
        ...status,
        phoneNumber: status.phoneNumber ?? a.phoneNumber,
        lastConnectedAt: a.lastConnectedAt?.toISOString() ?? null,
        name: a.name,
        unreadChats: unreadBy.get(a.id) ?? 0,
      };
    });
  }

  /** Register a new number; it shows a QR once an admin clicks Connect. */
  async addAccount(name: string): Promise<string> {
    const account = await prisma.waAccount.create({
      data: { name, provider: 'baileys', status: 'disconnected', authDir: 'pending' },
    });
    // Each account keeps its own login files, named after its id
    const updated = await prisma.waAccount.update({
      where: { id: account.id },
      data: { authDir: `wa-auth/${account.id}` },
    });
    await this.startSession(updated);
    return account.id;
  }

  async renameAccount(accountId: string, name: string) {
    this.get(accountId);
    await prisma.waAccount.update({ where: { id: accountId }, data: { name } });
  }

  async connect(accountId: string) {
    const s = this.get(accountId);
    s.error = null;
    // start() is idempotent: it cancels pending reconnect delays and is a
    // no-op when the socket is already live, so a user click always helps.
    await s.provider.start();
  }

  async logout(accountId: string) {
    const s = this.get(accountId);
    await s.provider.logout();
    // Forget the number so the same phone can be linked again later
    await prisma.waAccount.update({ where: { id: accountId }, data: { phoneNumber: null } });
  }

  async markRead(accountId: string, chatJid: string, messageIds: string[]) {
    await this.sessions.get(accountId)?.provider.markRead(chatJid, messageIds);
  }

  async stop() {
    await Promise.all([...this.sessions.values()].map((s) => s.provider.stop()));
  }
}

export const sessionManager = new SessionManager();
