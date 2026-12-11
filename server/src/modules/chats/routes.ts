import type { FastifyInstance } from 'fastify';
import { sendMessageSchema } from '@mb/shared';
import { prisma } from '../../db.js';
import { requireAuth } from '../auth/guard.js';
import { sessionManager } from '../wa/session-manager.js';
import { MediaUnavailableError, NotConnectedError } from '../wa/inbound-pipeline.js';
import { logger } from '../../logger.js';
import { messageInclude, toChatDTO, toMessageDTO } from './serialize.js';

export async function chatRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireAuth);

  // Pages of chats, most recent first. The client shows the first page at once
  // and pulls the rest in the background.
  app.get('/api/chats', async (req) => {
    const { search, accountId, limit, offset } = req.query as {
      search?: string;
      accountId?: string;
      limit?: string;
      offset?: string;
    };
    const take = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const skip = Math.max(Number(offset) || 0, 0);
    const chats = await prisma.chat.findMany({
      where: {
        archived: false,
        // Channels, status updates and broadcast lists are not conversations
        NOT: [{ jid: { endsWith: '@newsletter' } }, { jid: { endsWith: '@broadcast' } }],
        ...(accountId ? { waAccountId: accountId } : {}),
        ...(search
          ? {
              OR: [
                { contact: { pushName: { contains: search, mode: 'insensitive' } } },
                { contact: { phone: { contains: search } } },
                { contact: { customer: { name: { contains: search, mode: 'insensitive' } } } },
              ],
            }
          : {}),
      },
      orderBy: [{ lastMessageAt: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }],
      skip,
      take: take + 1, // one extra tells us whether more pages exist
      include: { contact: { include: { customer: { select: { name: true } } } } },
    });
    const hasMore = chats.length > take;
    if (hasMore) chats.pop();

    // Newest message per chat for the preview line. One indexed lookup per chat;
    // a nested Prisma include would load every message of every chat instead.
    const ids = chats.map((c) => c.id);
    const last = ids.length
      ? await prisma.$queryRaw<Array<{ chat_id: string; body: string; type: string; direction: string }>>`
          SELECT c.id AS chat_id, m.body, m.type::text AS type, m.direction::text AS direction
          FROM unnest(${ids}::text[]) AS c(id)
          CROSS JOIN LATERAL (
            SELECT body, type, direction FROM messages
            WHERE chat_id = c.id ORDER BY timestamp DESC LIMIT 1
          ) m`
      : [];
    const lastBy = new Map(last.map((m) => [m.chat_id, m]));

    return {
      chats: chats.map((c) => {
        const m = lastBy.get(c.id);
        return toChatDTO({ ...c, messages: m ? [m as any] : [] });
      }),
      hasMore,
    };
  });

  app.get('/api/chats/:id/messages', async (req, reply) => {
    const { id } = req.params as { id: string };
    // Pages run newest → oldest. `before` + `beforeId` is the oldest message the
    // client already has; the id breaks ties between messages in the same second.
    const { before, beforeId, limit } = req.query as { before?: string; beforeId?: string; limit?: string };
    const take = Math.min(Number(limit) || 20, 200);
    const beforeDate = before ? new Date(before) : null;

    const chat = await prisma.chat.findUnique({ where: { id }, include: { contact: true } });
    if (!chat) return reply.code(404).send({ error: 'chat not found' });

    const messages = await prisma.message.findMany({
      where: {
        chatId: id,
        ...(beforeDate
          ? {
              OR: [
                { timestamp: { lt: beforeDate } },
                ...(beforeId ? [{ timestamp: beforeDate, id: { lt: beforeId } }] : []),
              ],
            }
          : {}),
      },
      orderBy: [{ timestamp: 'desc' }, { id: 'desc' }],
      take: take + 1, // one extra tells us whether older messages exist
      include: messageInclude,
    });
    const hasMore = messages.length > take;
    if (hasMore) messages.pop();

    // In groups, resolve sender JIDs to contact names for display
    let names = new Map<string, string>();
    if (chat.contact.isGroup) {
      const jids = [...new Set(messages.map((m) => m.senderJid).filter((j): j is string => !!j && j !== 'me'))];
      if (jids.length) {
        const contacts = await prisma.contact.findMany({
          where: { waAccountId: chat.waAccountId, jid: { in: jids } },
          select: { jid: true, pushName: true },
        });
        names = new Map(contacts.filter((c) => c.pushName).map((c) => [c.jid, c.pushName!]));
      }
    }

    // Chronological order for the client
    return {
      messages: messages.reverse().map((m) => toMessageDTO(m, m.senderJid ? names.get(m.senderJid) : null)),
      hasMore,
    };
  });

  app.post('/api/chats/:id/messages', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = sendMessageSchema.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'text or mediaId required' });
    const chat = await prisma.chat.findUnique({ where: { id }, select: { waAccountId: true } });
    if (!chat) return reply.code(404).send({ error: 'chat not found' });

    try {
      // Reply from the same number the customer wrote to
      const dto = await sessionManager.sendQueueFor(chat.waAccountId).enqueue({
        chatId: id,
        userId: req.user.sub,
        text: body.data.text,
        mediaId: body.data.mediaId,
        quotedMessageId: body.data.quotedMessageId,
      });
      return { message: dto };
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });

  app.post('/api/chats/:id/messages/:messageId/retry', async (req, reply) => {
    const { id, messageId } = req.params as { id: string; messageId: string };
    const chat = await prisma.chat.findUnique({ where: { id }, select: { waAccountId: true } });
    if (!chat) return reply.code(404).send({ error: 'chat not found' });
    // The message must belong to this chat, or it'd be resent from the wrong number
    const owned = await prisma.message.count({ where: { id: messageId, chatId: id } });
    if (!owned) return reply.code(404).send({ error: 'message not found' });
    try {
      await sessionManager.sendQueueFor(chat.waAccountId).retry(messageId);
      return { ok: true };
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });

  // Download a message's image/document from WhatsApp on first view
  app.post('/api/chats/:id/messages/:messageId/media', async (req, reply) => {
    const { id, messageId } = req.params as { id: string; messageId: string };
    const chat = await prisma.chat.findUnique({ where: { id }, select: { waAccountId: true } });
    if (!chat) return reply.code(404).send({ error: 'chat not found' });
    const owned = await prisma.message.count({ where: { id: messageId, chatId: id } });
    if (!owned) return reply.code(404).send({ error: 'message not found' });
    try {
      await sessionManager.ensureMedia(chat.waAccountId, messageId);
    } catch (err) {
      if (err instanceof MediaUnavailableError) return reply.code(410).send({ error: err.message });
      if (err instanceof NotConnectedError) return reply.code(409).send({ error: err.message });
      logger.warn({ err, messageId }, 'media download failed');
      return reply.code(502).send({ error: 'could not download from WhatsApp' });
    }
    const full = await prisma.message.findUnique({ where: { id: messageId }, include: messageInclude });
    return { message: full ? toMessageDTO(full) : null };
  });

  app.post('/api/chats/:id/read', async (req, reply) => {
    const { id } = req.params as { id: string };
    const chat = await prisma.chat.findUnique({ where: { id } });
    if (!chat) return reply.code(404).send({ error: 'chat not found' });

    await prisma.chat.update({ where: { id }, data: { unreadCount: 0 } });

    // Send read receipts for the latest inbound messages
    const recent = await prisma.message.findMany({
      where: { chatId: id, direction: 'inbound' },
      orderBy: { timestamp: 'desc' },
      take: 20,
      select: { waMessageId: true },
    });
    if (recent.length) {
      void sessionManager.markRead(chat.waAccountId, chat.jid, recent.map((m) => m.waMessageId)).catch(() => {});
    }
    return { ok: true };
  });
}
