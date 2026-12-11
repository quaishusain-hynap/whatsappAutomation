import type { FastifyInstance } from 'fastify';
import { waAccountSchema } from '@mb/shared';
import { requireAdmin, requireAuth } from '../auth/guard.js';
import { audit } from '../audit/audit.js';
import { sessionManager } from './session-manager.js';

export async function waRoutes(app: FastifyInstance) {
  /** All linked numbers. QR codes are only exposed to admins. */
  app.get('/api/wa/accounts', { preHandler: requireAuth }, async (req) => {
    const accounts = await sessionManager.listAccounts();
    if (req.user.role === 'admin') return { accounts };
    return { accounts: accounts.map((a) => ({ ...a, qrDataUrl: null })) };
  });

  app.post('/api/wa/accounts', { preHandler: requireAdmin }, async (req, reply) => {
    const body = waAccountSchema.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'name is required' });
    const id = await sessionManager.addAccount(body.data.name);
    await audit({ userId: req.user.sub, action: 'wa.account_add', entityType: 'wa_account', entityId: id });
    return { accounts: await sessionManager.listAccounts() };
  });

  app.patch('/api/wa/accounts/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = waAccountSchema.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'name is required' });
    try {
      await sessionManager.renameAccount(id, body.data.name);
    } catch (err) {
      return reply.code(404).send({ error: (err as Error).message });
    }
    await audit({ userId: req.user.sub, action: 'wa.account_rename', entityType: 'wa_account', entityId: id });
    return { accounts: await sessionManager.listAccounts() };
  });

  app.post('/api/wa/accounts/:id/connect', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      await sessionManager.connect(id);
    } catch (err) {
      return reply.code(404).send({ error: (err as Error).message });
    }
    await audit({ userId: req.user.sub, action: 'wa.connect', entityType: 'wa_account', entityId: id });
    return sessionManager.getStatus(id);
  });

  app.post('/api/wa/accounts/:id/logout', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      await sessionManager.logout(id);
    } catch (err) {
      return reply.code(404).send({ error: (err as Error).message });
    }
    await audit({ userId: req.user.sub, action: 'wa.logout', entityType: 'wa_account', entityId: id });
    return sessionManager.getStatus(id);
  });
}
