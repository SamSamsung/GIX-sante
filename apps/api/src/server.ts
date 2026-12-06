/**
 * API REST — rôles operator / doc / chief (v2), contrôle d'accès strict, journal des accès et des actions.
 * Toutes les écritures passent par `dispatch` (même moteur que le mode démo hors-ligne) : le Doc et
 * l'opérateur modifient les mêmes données, et chaque changement est tracé.
 * Production : PostgreSQL chiffré (StoreAdapter), TLS 1.3, hébergeur HDS (France).
 */
import { timingSafeEqual } from 'node:crypto';
import cors from '@fastify/cors';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import {
  buildDashboard,
  buildDemoStore,
  canAccessOperator,
  CommandError,
  computeAlerts,
  computeUnread,
  dispatch,
  dispatchOrg,
  docOverview,
  docRevokedOperators,
  getAudit,
  getDevicesView,
  getHistory,
  getNormalizationView,
  getProfileView,
  getRecovery,
  getScoreDetail,
  ingest,
  SCORE_KEYS,
  toICS,
  uid,
  type Actor,
  type Command,
  type ConsentScope,
  type HistoryKind,
  type OrgCommand,
  type Permission,
  type ScoreKey,
} from '@gix/core';
import { aiConfigured, aiInfo, handleAi } from '@gix/ai';
import { fetchGarminActivityDetails, fetchGarminPersonal, garminKeyEnvName, GarminPersonalError } from '../../../api/_lib/garmin-personal-client';
import { actorFromProxyHeaders, authMode, issueScopedToken, issueToken, verifyScopedToken, verifyToken } from './auth';
import { garminConfigFromEnv, registerGarminEnterprise } from './garmin-enterprise';
import { storeAdapterFromEnv } from './persistence';
import { RetryQueue } from './queue';
import { CommandSchema, OrgCommandSchema } from './schemas';
import { registerWebApp } from './static';
import { vaultFromEnv } from './vault';

// Stockage : base interne via un StoreAdapter (GIX_DATA_FILE pour l'adaptateur fichier de référence), sinon démo en mémoire
const adapter = storeAdapterFromEnv();
const store = (await adapter?.load()) ?? buildDemoStore(new Date());

let saveTimer: NodeJS.Timeout | null = null;
let saveInFlight: Promise<void> = Promise.resolve();
const flushNow = () => {
  if (!adapter) return Promise.resolve();
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  saveInFlight = adapter.save(store).catch((err) => {
    app.log.error({ err }, 'Échec de sauvegarde du store');
  });
  return saveInFlight;
};
const persist = () => {
  if (!adapter || saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void flushNow();
  }, 300);
};

// ── Révisions par opérateur + Server-Sent Events (remplace le polling aveugle) ──
let revision = 1;
type SseClient = { actor: Actor; reply: FastifyReply };
const sseClients = new Set<SseClient>();

function notifyChanged(operatorId?: string) {
  revision++;
  persist();
  const payload = `event: change\ndata: ${JSON.stringify({ revision, operatorId: operatorId ?? '*' })}\n\n`;
  for (const c of sseClients) {
    // Un opérateur ne reçoit que ses propres changements (ou globaux) ; un Doc reçoit ceux de ses opérateurs rattachés
    if (operatorId && c.actor.role === 'operator' && c.actor.userId !== operatorId) continue;
    if (operatorId && c.actor.role === 'doc') {
      const p = store.profiles.find((x) => x.userId === operatorId);
      if (p && p.docId !== c.actor.userId) continue;
    }
    try {
      c.reply.raw.write(payload);
    } catch {
      sseClients.delete(c);
    }
  }
}

const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'info' }, bodyLimit: 8 * 1024 * 1024 });

// CORS : en production, limité à GIX_PUBLIC_URL (même origine) ; en local sans GIX_PUBLIC_URL, autorisé pour Vite
const publicOrigin = (() => {
  const raw = process.env.GIX_PUBLIC_URL?.trim();
  if (!raw) return null;
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
})();
await app.register(cors, {
  origin: process.env.NODE_ENV === 'production' && publicOrigin ? [publicOrigin] : true,
});

// En-têtes de sécurité HTTP (défense en profondeur)
app.addHook('onSend', async (_req, reply) => {
  reply.header('x-content-type-options', 'nosniff');
  reply.header('x-frame-options', 'DENY');
  reply.header('referrer-policy', 'no-referrer');
  reply.header('permissions-policy', 'geolocation=(), microphone=()');
  if (process.env.NODE_ENV === 'production') {
    reply.header('strict-transport-security', 'max-age=31536000; includeSubDomains');
  }
});

// Limitation de débit légère par IP + famille de route (fenêtre glissante 1 min)
const rateBuckets = new Map<string, number[]>();
function checkRate(req: FastifyRequest, reply: FastifyReply, bucket: string, maxPerMin: number): boolean {
  const ip = req.ip || 'local';
  const key = `${bucket}:${ip}`;
  const now = Date.now();
  const hits = (rateBuckets.get(key) ?? []).filter((t) => now - t < 60_000);
  if (hits.length >= maxPerMin) {
    reply.header('retry-after', '60').code(429).send({ error: 'Trop de requêtes, réessaie dans un instant' });
    return false;
  }
  hits.push(now);
  rateBuckets.set(key, hits);
  if (rateBuckets.size > 5000) {
    for (const [k, ts] of rateBuckets) if (!ts.some((t) => now - t < 60_000)) rateBuckets.delete(k);
  }
  return true;
}

const sameSecret = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

const queue = new RetryQueue(
  (job) => {
    const { deviceId, summaryType, body } = job.payload as { deviceId: string; summaryType: string; body: unknown };
    const dev = store.devices.find((d) => d.id === deviceId);
    ingest(store, deviceId, summaryType, body);
    notifyChanged(dev?.operatorId);
  },
  5,
  { onDead: (job) => app.log.error({ jobId: job.id, kind: job.kind, error: job.lastError }, 'Webhook en échec définitif') },
);

declare module 'fastify' {
  interface FastifyRequest {
    actor?: Actor;
    consentScope?: ConsentScope[];
  }
}

app.addHook('onRequest', async (req) => {
  if (authMode() === 'proxy') {
    req.actor = actorFromProxyHeaders(req.headers) ?? undefined;
    return;
  }
  // En mode demo : jeton Bearer uniquement (les routes ICS / SSE utilisent un jeton dédié à périmètre restreint)
  const h = req.headers.authorization;
  req.actor = verifyToken(h?.startsWith('Bearer ') ? h.slice(7) : undefined) ?? undefined;
});

function guard(req: FastifyRequest, reply: FastifyReply, operatorId: string, perm: Permission, action: string) {
  if (!req.actor) {
    reply.code(401).send({ error: 'Authentification requise' });
    return false;
  }
  const d = canAccessOperator(store, req.actor, operatorId, perm);
  if (!d.ok) {
    reply.code(d.status).send({ error: d.reason });
    return false;
  }
  req.consentScope = d.scope;
  if (d.audit) store.accessLog.push({ id: uid('log'), operatorId, actorId: req.actor.userId, actorRole: req.actor.role, action, at: new Date().toISOString() });
  return true;
}

// ── Garmin entreprise (Health API) : activé dès que les clés de l'entreprise sont configurées ──
const garminCfg = garminConfigFromEnv();
const vault = vaultFromEnv();
const garmin = garminCfg
  ? registerGarminEnterprise(app, garminCfg, { store, vault, guard, changed: notifyChanged })
  : null;

app.get('/api/health', async () => ({
  ok: true,
  mode: 'api',
  auth: authMode(),
  ai: aiConfigured(),
  aiProvider: aiInfo().provider,
  sse: true,
  garmin: { enterprise: !!garmin },
  queue: queue.stats(),
  garminQueue: garmin?.queue.stats(),
}));
app.get('/api/revision', async () => ({ revision }));

// ── Flux temps réel SSE (changements ciblés par acteur) ──
app.get('/api/events-token', async (req, reply) => {
  if (!req.actor) return reply.code(401).send({ error: 'Authentification requise' });
  return { token: issueScopedToken(req.actor, 'events', 12 * 3600_000) };
});

app.get<{ Querystring: { token?: string } }>('/api/events', async (req, reply) => {
  const actor = req.actor ?? verifyScopedToken(req.query?.token, 'events');
  if (!actor) return reply.code(401).send({ error: 'Authentification requise' });
  reply.hijack();
  reply.raw.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  reply.raw.write(`event: ready\ndata: ${JSON.stringify({ revision })}\n\n`);
  const client: SseClient = { actor, reply };
  sseClients.add(client);
  const keepAlive = setInterval(() => {
    try {
      reply.raw.write(': ping\n\n');
    } catch {
      clearInterval(keepAlive);
      sseClients.delete(client);
    }
  }, 25_000);
  req.raw.on('close', () => {
    clearInterval(keepAlive);
    sseClients.delete(client);
  });
});

app.get('/api/demo/users', async (_req, reply) => {
  // Liste des profils : seulement en démonstration (en production, l'identité vient du SSO)
  if (authMode() !== 'demo') return reply.code(404).send({ error: 'Connexion de démonstration désactivée' });
  return store.users.map((u) => ({ id: u.id, role: u.role, firstName: u.firstName, lastName: u.lastName, callsign: u.callsign }));
});
/** Utilisateur connecté (mode proxy : identité transmise par le SSO de l'entreprise). */
app.get('/api/auth/me', async (req, reply) => {
  const u = req.actor ? store.users.find((x) => x.id === req.actor!.userId) : undefined;
  if (!u) return reply.code(401).send({ error: 'Authentification requise' });
  return { id: u.id, role: u.role, firstName: u.firstName, lastName: u.lastName, callsign: u.callsign };
});
app.post<{ Body: { userId: string } }>('/api/auth/demo', async (req, reply) => {
  if (authMode() !== 'demo') return reply.code(404).send({ error: 'Connexion de démonstration désactivée' });
  if (!checkRate(req, reply, 'auth', 60)) return;
  const u = store.users.find((x) => x.id === req.body?.userId);
  if (!u) return reply.code(404).send({ error: 'Utilisateur inconnu' });
  return { token: issueToken({ userId: u.id, role: u.role }), user: u };
});

type OpParams = { Params: { id: string } };

app.get<OpParams>('/api/operators/:id/dashboard', async (req, reply) => {
  if (!guard(req, reply, req.params.id, 'dashboard:read', 'Consultation du tableau de bord')) return;
  return buildDashboard(store, req.params.id, new Date());
});

app.get<{ Params: { id: string; key: string } }>('/api/operators/:id/scores/:key', async (req, reply) => {
  if (!SCORE_KEYS.includes(req.params.key as ScoreKey)) return reply.code(404).send({ error: 'Score inconnu' });
  if (!guard(req, reply, req.params.id, 'score:read', `Consultation du score ${req.params.key}`)) return;
  try {
    return getScoreDetail(store, req.params.id, req.params.key as ScoreKey, new Date(), 30, undefined, req.consentScope);
  } catch (e) {
    if (e instanceof CommandError) return reply.code(e.status).send({ error: e.message });
    throw e;
  }
});

app.get<{ Params: { id: string; kind: string } }>('/api/operators/:id/history/:kind', async (req, reply) => {
  if (!['forme', 'sommeil', 'douleur', 'nutrition'].includes(req.params.kind)) return reply.code(404).send({ error: 'Historique inconnu' });
  if (!guard(req, reply, req.params.id, 'score:read', `Consultation de l'historique ${req.params.kind}`)) return;
  try {
    return getHistory(store, req.params.id, req.params.kind as HistoryKind, new Date(), 14, req.consentScope);
  } catch (e) {
    if (e instanceof CommandError) return reply.code(e.status).send({ error: e.message });
    throw e;
  }
});

app.get<OpParams>('/api/operators/:id/profile', async (req, reply) => {
  if (!guard(req, reply, req.params.id, 'dashboard:read', 'Consultation du profil')) return;
  return getProfileView(store, req.params.id, new Date());
});

app.get<OpParams>('/api/operators/:id/recovery', async (req, reply) => {
  if (!guard(req, reply, req.params.id, 'dashboard:read', 'Consultation de la Récupération')) return;
  if (req.consentScope && !req.consentScope.includes('injuries')) return reply.code(403).send({ error: 'Catégorie Récupération non partagée' });
  return getRecovery(store, req.params.id, new Date());
});

/** Toutes les écritures (opérateur et Doc), validées par Zod. */
app.post<OpParams & { Body: { command: Command } }>('/api/operators/:id/commands', async (req, reply) => {
  if (!req.actor) return reply.code(401).send({ error: 'Authentification requise' });
  if (!checkRate(req, reply, 'commands', 180)) return;
  const parsed = CommandSchema.safeParse(req.body?.command);
  if (!parsed.success) {
    return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Commande invalide' });
  }
  try {
    const cmd = parsed.data as Command;
    const result = dispatch(store, req.actor, req.params.id, cmd, new Date());
    // Effacement RGPD complet : révoquer aussi les jetons Garmin dans le coffre
    if (cmd.type === 'data.erase' && garmin && result && typeof result === 'object' && 'garminExternalIds' in result) {
      const ids = (result as { garminExternalIds?: string[] }).garminExternalIds ?? [];
      if (ids.length) await garmin.purgeExternalIds(ids);
    }
    notifyChanged(req.params.id);
    return { ok: true, result, revision };
  } catch (e) {
    if (e instanceof CommandError) return reply.code(e.status).send({ error: e.message });
    throw e;
  }
});

/** Journal : mes propres actions. */
app.get('/api/me/audit', async (req, reply) => {
  if (!req.actor) return reply.code(401).send({ error: 'Authentification requise' });
  return getAudit(store, { actorId: req.actor.userId });
});

/** Journal : tout ce qui a été fait sur les données d'un opérateur (par lui ou par le staff). */
app.get<OpParams>('/api/operators/:id/audit', async (req, reply) => {
  if (!guard(req, reply, req.params.id, 'accesslog:read', 'Lecture du journal')) return;
  return getAudit(store, { operatorId: req.params.id });
});

app.get<OpParams>('/api/operators/:id/access-log', async (req, reply) => {
  if (!guard(req, reply, req.params.id, 'accesslog:read', 'Lecture du journal des accès')) return;
  return store.accessLog.filter((l) => l.operatorId === req.params.id).sort((a, b) => b.at.localeCompare(a.at));
});

app.get<OpParams>('/api/operators/:id/alerts', async (req, reply) => {
  if (!guard(req, reply, req.params.id, 'alerts:read', 'Consultation des alertes')) return;
  const scope = req.consentScope;
  return computeAlerts(store, req.params.id, new Date()).filter((a) => {
    if (!scope) return true;
    if (a.kind === 'persistent_pain') return scope.includes('pain');
    if (a.kind === 'rehab_not_followed') return scope.includes('injuries');
    return true;
  });
});

/** Jeton dédié (périmètre calendrier uniquement) pour l'abonnement ICS. */
app.get<OpParams>('/api/operators/:id/calendar-token', async (req, reply) => {
  if (!guard(req, reply, req.params.id, 'dashboard:read', 'Création lien calendrier')) return;
  return { token: issueScopedToken(req.actor!, 'calendar', 30 * 86_400_000, req.params.id) };
});

app.get<OpParams & { Querystring: { token?: string } }>('/api/operators/:id/calendar.ics', async (req, reply) => {
  if (!req.actor && req.query?.token) {
    req.actor = verifyScopedToken(req.query.token, 'calendar', req.params.id) ?? undefined;
  }
  if (!guard(req, reply, req.params.id, 'dashboard:read', 'Synchronisation calendrier')) return;
  reply.header('content-type', 'text/calendar; charset=utf-8');
  return toICS(store.calendar.filter((c) => c.operatorId === req.params.id));
});

app.get<OpParams>('/api/operators/:id/export', async (req, reply) => {
  if (!guard(req, reply, req.params.id, 'export:read', 'Export des données')) return;
  const id = req.params.id;
  const mine = <T extends { operatorId: string }>(xs: T[]) => xs.filter((x) => x.operatorId === id);
  reply.header('content-disposition', `attachment; filename="export-${id}.json"`);
  return {
    exportedAt: new Date().toISOString(),
    profile: store.profiles.find((p) => p.userId === id),
    ...Object.fromEntries((['consents', 'devices', 'sleeps', 'dailies', 'activities', 'glucose', 'meals', 'hydration', 'checkins', 'injuries', 'plans', 'completions', 'events', 'calendar', 'weights', 'accessLog', 'audit'] as const).map((k) => [k, mine(store[k] as Array<{ operatorId: string }>)])),
  };
});

// ── Référentiel capteurs & appareils ──
app.get('/api/normalization', async (req, reply) => {
  if (!req.actor) return reply.code(401).send({ error: 'Authentification requise' });
  return getNormalizationView(store);
});
app.post<{ Body: { command: OrgCommand } }>('/api/normalization/commands', async (req, reply) => {
  if (!req.actor) return reply.code(401).send({ error: 'Authentification requise' });
  const parsed = OrgCommandSchema.safeParse(req.body?.command);
  if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Commande invalide' });
  try {
    const result = dispatchOrg(store, req.actor, parsed.data as OrgCommand, new Date());
    notifyChanged();
    return { ok: true, result, revision };
  } catch (e) {
    if (e instanceof CommandError) return reply.code(e.status).send({ error: e.message });
    throw e;
  }
});
app.get<OpParams>('/api/operators/:id/unread', async (req, reply) => {
  if (!req.actor || req.actor.userId !== req.params.id) return reply.code(403).send({ error: 'Accès limité à tes propres nouveautés' });
  return computeUnread(store, req.params.id);
});
app.get<OpParams>('/api/operators/:id/devices', async (req, reply) => {
  if (!guard(req, reply, req.params.id, 'dashboard:read', 'Consultation des appareils')) return;
  return getDevicesView(store, req.params.id, new Date());
});

// ── Espace Doc ──
app.get('/api/doc/overview', async (req, reply) => {
  if (req.actor?.role !== 'doc') return reply.code(403).send({ error: 'Réservé au staff santé' });
  return docOverview(store, req.actor.userId, new Date());
});
app.get('/api/doc/revoked', async (req, reply) => {
  if (req.actor?.role !== 'doc') return reply.code(403).send({ error: 'Réservé au staff santé' });
  return docRevokedOperators(store, req.actor.userId);
});

// ── Agent IA repas (IA interne par défaut, ou adaptateur prototype ; simulation client si absent) ──
for (const step of ['recognize', 'nutrition'] as const) {
  app.post(`/api/ai/${step}`, async (req, reply) => {
    if (!req.actor) return reply.code(401).send({ error: 'Authentification requise' });
    if (!checkRate(req, reply, `ai:${step}`, 30)) return;
    const out = await handleAi(step, req.body);
    return reply.code(out.status).send(out.json);
  });
}

// ── Synchro réelle Garmin Connect (clé personnelle de l'opérateur, jamais envoyée au navigateur) ──
app.post<{ Params: { id: string; deviceId: string }; Querystring: { days?: string } }>('/api/operators/:id/devices/:deviceId/sync', async (req, reply) => {
  if (!guard(req, reply, req.params.id, 'history:write', 'Synchronisation de la montre')) return;
  if (!checkRate(req, reply, 'garmin:sync', 20)) return;
  const device = store.devices.find((d) => d.id === req.params.deviceId && d.operatorId === req.params.id && d.active);
  if (!device || device.link !== 'garmin_personal') return reply.code(404).send({ error: 'Appareil sans connexion réelle' });
  const key = process.env[garminKeyEnvName(req.params.id)];
  if (!key) return reply.code(404).send({ error: 'Aucune clé Garmin configurée pour cet opérateur' });
  try {
    const payload = await fetchGarminPersonal(key, { days: Number(req.query.days ?? 30) || 30 });
    const result = dispatch(store, req.actor!, req.params.id, { type: 'device.sync', id: device.id, payloadType: 'personal_api', payload }, new Date());
    notifyChanged(req.params.id);
    return { result };
  } catch (e) {
    if (e instanceof CommandError) return reply.code(e.status).send({ error: e.message });
    return reply.code(e instanceof GarminPersonalError ? e.status : 502).send({ error: (e as Error).message });
  }
});

/** Courbes et tracé d'une séance (clé personnelle Garmin), à la demande ; rien n'est stocké. */
app.get<{ Params: { id: string; garminId: string } }>('/api/operators/:id/activities/:garminId/details', async (req, reply) => {
  if (!guard(req, reply, req.params.id, 'score:read', 'Consultation du détail d\'une séance')) return;
  const key = process.env[garminKeyEnvName(req.params.id)];
  if (!key) return reply.code(404).send({ error: 'Détail non disponible pour cette montre' });
  try {
    return await fetchGarminActivityDetails(key, req.params.garminId);
  } catch (e) {
    return reply.code(e instanceof GarminPersonalError ? e.status : 502).send({ error: (e as Error).message });
  }
});

// ── Webhooks fournisseurs génériques (protégés par GIX_WEBHOOK_SECRET) ──
app.post<{ Params: { provider: string; summaryType: string }; Body: unknown; Querystring: { deviceId?: string } }>('/api/webhooks/:provider/:summaryType', async (req, reply) => {
  const secret = process.env.GIX_WEBHOOK_SECRET?.trim();
  const supplied = typeof req.headers['x-webhook-secret'] === 'string' ? req.headers['x-webhook-secret'] : '';
  if (!secret || !supplied || !sameSecret(supplied, secret)) return reply.code(404).send({ error: 'Introuvable' });
  if (!req.query.deviceId) return reply.code(400).send({ error: 'deviceId manquant' });
  const jobId = queue.push(`${req.params.provider}:${req.params.summaryType}`, { deviceId: req.query.deviceId, summaryType: req.params.summaryType, body: req.body });
  return reply.code(200).send({ accepted: jobId });
});

// ── Chef (v2) : réservé, non implémenté ──
app.get('/api/chief/teams/:teamId/trends', async (req, reply) => {
  if (req.actor?.role !== 'chief') return reply.code(403).send({ error: 'Réservé au rôle chef' });
  return reply.code(501).send({ error: 'Prévu en v2 : tendances agrégées (groupes ≥ 5), jamais de détail individuel' });
});

// Hébergement autonome : le serveur sert aussi l'application web (GIX_WEB_DIR, ex. apps/web/dist)
if (process.env.GIX_WEB_DIR) registerWebApp(app, process.env.GIX_WEB_DIR);

// Arrêt propre : vider la sauvegarde différée avant de quitter le processus
let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info(`Signal ${signal} reçu · sauvegarde et arrêt…`);
  for (const c of sseClients) {
    try {
      c.reply.raw.end();
    } catch {
      /* ignore */
    }
  }
  sseClients.clear();
  await flushNow();
  await saveInFlight;
  await app.close();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

const port = Number(process.env.PORT ?? 8787);
await app.listen({ port, host: '0.0.0.0' });
