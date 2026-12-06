/**
 * Garmin Connect Developer Program — accès ENTREPRISE (Health API), pour toute l'équipe.
 *
 * Parcours :
 *  1. L'opérateur clique « Connecter ma montre Garmin » → POST /api/operators/:id/garmin/connect
 *     → URL d'autorisation Garmin (OAuth 2.0 + PKCE). Il se connecte chez Garmin et choisit ce qu'il partage.
 *  2. Garmin redirige vers GET /api/garmin/oauth/callback → échange du code contre les jetons
 *     (rangés chiffrés dans le coffre), lecture de l'identifiant Garmin, création de l'appareil,
 *     demande d'historique (backfill) des 30 derniers jours.
 *  3. Ensuite Garmin ENVOIE les données au serveur dès que la montre synchronise :
 *     POST /api/garmin/webhooks/<GARMIN_WEBHOOK_TOKEN> (push = données dans le corps,
 *     ping = URL à rappeler avec le jeton de l'opérateur). Réponse 200 immédiate, traitement en file.
 *  4. Déconnexion depuis l'app (DELETE /api/operators/:id/garmin) ou depuis Garmin Connect
 *     (webhook « deregistrations ») → jetons supprimés, synchro arrêtée, historique conservé.
 *
 * Configuration (variables d'environnement, voir .env.example) :
 *  GARMIN_CLIENT_ID, GARMIN_CLIENT_SECRET   clés de l'application entreprise (portail développeur Garmin)
 *  GIX_PUBLIC_URL                           adresse publique du serveur (https://…), sert aux URL de retour
 *  GARMIN_WEBHOOK_TOKEN                     secret long et aléatoire placé dans l'URL des webhooks
 *  GARMIN_AUTH_URL / GARMIN_TOKEN_URL / GARMIN_API_BASE   adresses Garmin (valeurs par défaut ci-dessous)
 *  GARMIN_BACKFILL_DAYS                     historique demandé à la connexion (30 par défaut, 0 = aucun)
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ingest, uid, type DataStore, type Device, type Permission } from '@gix/core';
import { RetryQueue } from './queue';
import type { Vault } from './vault';

export interface GarminConfig {
  clientId: string;
  clientSecret: string;
  publicUrl: string;
  webhookToken: string;
  authUrl: string;
  tokenUrl: string;
  apiBase: string;
  backfillDays: number;
}

/** Lit la configuration ; `null` si l'accès entreprise n'est pas configuré (l'app reste en connexion simulée). */
export function garminConfigFromEnv(env = process.env): GarminConfig | null {
  const clientId = env.GARMIN_CLIENT_ID?.trim();
  const clientSecret = env.GARMIN_CLIENT_SECRET?.trim();
  const publicUrl = env.GIX_PUBLIC_URL?.trim().replace(/\/+$/, '');
  const webhookToken = env.GARMIN_WEBHOOK_TOKEN?.trim();
  if (!clientId || !clientSecret || !publicUrl || !webhookToken) return null;
  if (webhookToken.length < 24) throw new Error('GARMIN_WEBHOOK_TOKEN doit faire au moins 24 caractères aléatoires');
  return {
    clientId,
    clientSecret,
    publicUrl,
    webhookToken,
    authUrl: env.GARMIN_AUTH_URL || 'https://connect.garmin.com/oauth2Confirm',
    tokenUrl: env.GARMIN_TOKEN_URL || 'https://diauth.garmin.com/di-oauth2-service/oauth/token',
    apiBase: (env.GARMIN_API_BASE || 'https://apis.garmin.com').replace(/\/+$/, ''),
    backfillDays: Math.max(0, Math.min(Number(env.GARMIN_BACKFILL_DAYS ?? 30) || 0, 90)),
  };
}

/** Jetons d'un opérateur (dans le coffre chiffré, jamais dans la base de santé ni dans le navigateur). */
export interface GarminTokens {
  operatorId: string;
  garminUserId: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  refreshExpiresAt: number;
  permissions: string[];
}

/** Types de résumés convertis par l'adaptateur Garmin (les autres sont acquittés et ignorés). */
export const GARMIN_SUMMARY_TYPES = ['dailies', 'sleeps', 'hrv', 'stressDetails', 'activities'] as const;
const DEREG_KEYS = ['deregistrations', 'deregistration'];
const PERM_KEYS = ['userPermissionsChange', 'userPermissions', 'permissions'];

type Guard = (req: FastifyRequest, reply: FastifyReply, operatorId: string, perm: Permission, action: string) => boolean;
interface Deps {
  store: DataStore;
  vault: Vault;
  guard: Guard;
  /** À appeler après toute modification du store (révision + SSE + enregistrement). */
  changed: (operatorId?: string) => void;
  fetch?: typeof fetch;
  log?: (msg: string) => void;
}

const b64url = (b: Buffer) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const pkcePair = () => {
  const verifier = b64url(randomBytes(64)); // 86 caractères (43 à 128 autorisés)
  return { verifier, challenge: b64url(createHash('sha256').update(verifier).digest()) };
};
const tokenKey = (garminUserId: string) => `garmin:${garminUserId}`;
const sameSecret = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export class GarminHttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export function registerGarminEnterprise(app: FastifyInstance, cfg: GarminConfig, deps: Deps) {
  const { store, vault, guard, changed } = deps;
  const f = deps.fetch ?? fetch;
  const log = deps.log ?? ((m: string) => app.log.info(m));
  const redirectUri = `${cfg.publicUrl}/api/garmin/oauth/callback`;
  /** Autorisations en cours (state → opérateur + vérificateur PKCE), valables 10 minutes. */
  const pending = new Map<string, { operatorId: string; verifier: string; exp: number }>();

  const deviceFor = (garminUserId: string) => store.devices.find((d) => d.link === 'garmin_health' && d.externalId === garminUserId && d.active);

  async function tokenRequest(body: Record<string, string>) {
    const res = await f(cfg.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret, ...body }).toString(),
    });
    if (!res.ok) throw new GarminHttpError(res.status, `Garmin a refusé l'échange de jeton (HTTP ${res.status})`);
    const j = (await res.json()) as { access_token: string; refresh_token: string; expires_in?: number; refresh_token_expires_in?: number };
    if (!j.access_token || !j.refresh_token) throw new GarminHttpError(502, 'Réponse de jeton Garmin incomplète');
    return {
      accessToken: j.access_token,
      refreshToken: j.refresh_token,
      expiresAt: Date.now() + (j.expires_in ?? 86_400) * 1000,
      refreshExpiresAt: Date.now() + (j.refresh_token_expires_in ?? 7_776_000) * 1000,
    };
  }

  /** Jeton valide (renouvelé 10 min avant expiration ; Garmin remplace aussi le jeton de renouvellement). */
  async function validToken(garminUserId: string): Promise<GarminTokens> {
    const t = vault.get<GarminTokens>(tokenKey(garminUserId));
    if (!t) throw new GarminHttpError(401, 'Opérateur non connecté à Garmin');
    if (t.expiresAt - Date.now() > 600_000) return t;
    const fresh = await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refreshToken });
    const next = { ...t, ...fresh };
    await vault.set(tokenKey(garminUserId), next);
    return next;
  }

  async function api<T>(accessToken: string, path: string, init?: RequestInit): Promise<{ status: number; body: T | null }> {
    const res = await f(`${cfg.apiBase}${path}`, { ...init, headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' } });
    const text = await res.text();
    return { status: res.status, body: text ? (JSON.parse(text) as T) : null };
  }

  async function requestBackfill(t: GarminTokens) {
    if (!cfg.backfillDays) return;
    const end = Math.floor(Date.now() / 1000);
    const start = end - cfg.backfillDays * 86_400;
    for (const type of GARMIN_SUMMARY_TYPES) {
      try {
        const r = await api(t.accessToken, `/wellness-api/rest/backfill/${type}?summaryStartTimeInSeconds=${start}&summaryEndTimeInSeconds=${end}`);
        log(`Garmin backfill ${type} → HTTP ${r.status}`);
      } catch (e) {
        log(`Garmin backfill ${type} impossible : ${(e as Error).message}`);
      }
    }
  }

  function stopDevice(garminUserId: string, reason: string) {
    const d = deviceFor(garminUserId);
    if (!d) return;
    d.active = false;
    store.events.push({ id: uid('evt'), operatorId: d.operatorId, at: new Date().toISOString(), kind: 'note', title: `Montre Garmin déconnectée (${reason}) · historique conservé`, addedBy: { role: 'system' } });
    changed(d.operatorId);
  }

  // ── Traitement des notifications (file avec reprise) ──
  const queue = new RetryQueue(
    async (job) => {
      const { type, garminUserId, entries } = job.payload as { type: string; garminUserId: string; entries: Array<Record<string, unknown>> };
      if (DEREG_KEYS.includes(type)) {
        await vault.delete(tokenKey(garminUserId));
        stopDevice(garminUserId, 'depuis Garmin Connect');
        return;
      }
      if (PERM_KEYS.includes(type)) {
        const t = vault.get<GarminTokens>(tokenKey(garminUserId));
        const perms = (entries.at(-1)?.permissions as string[] | undefined) ?? [];
        if (t) await vault.set(tokenKey(garminUserId), { ...t, permissions: perms });
        log(`Garmin : autorisations de ${garminUserId} → ${perms.join(', ') || 'aucune'}`);
        return;
      }
      const device = deviceFor(garminUserId);
      if (!device) return log(`Garmin : ${type} reçu pour un utilisateur inconnu ou déconnecté, ignoré`);
      const items: Array<Record<string, unknown>> = [];
      for (const e of entries) {
        if (typeof e.callbackURL === 'string') {
          // Ping : on rappelle Garmin, uniquement sur son domaine API (pas de requête vers une adresse arbitraire)
          const url = new URL(e.callbackURL);
          if (url.origin !== new URL(cfg.apiBase).origin) throw new Error(`callbackURL hors du domaine Garmin : ${url.origin}`);
          const t = await validToken(garminUserId);
          const r = await f(url, { headers: { authorization: `Bearer ${t.accessToken}`, accept: 'application/json' } });
          if (!r.ok) throw new Error(`Rappel Garmin ${type} : HTTP ${r.status}`);
          const data = (await r.json()) as unknown;
          items.push(...(Array.isArray(data) ? data : ((data as Record<string, unknown[]>)[type] ?? [])) as Array<Record<string, unknown>>);
        } else items.push(e);
      }
      if (!items.length) return;
      ingest(store, device.id, 'push', { [type]: items });
      changed(device.operatorId);
    },
    5,
    { onDead: (job) => log(`Garmin : échec définitif du job ${job.id} (${job.kind}) · ${job.lastError ?? 'erreur inconnue'}`) },
  );

  // ── 1. Lancer la connexion ──
  app.post<{ Params: { id: string } }>('/api/operators/:id/garmin/connect', async (req, reply) => {
    // Consentement : seul l'opérateur lui-même connecte son compte Garmin
    if (!guard(req, reply, req.params.id, 'profile:write', 'Connexion Garmin')) return;
    const { verifier, challenge } = pkcePair();
    const state = b64url(randomBytes(24));
    const now = Date.now();
    for (const [k, v] of pending) if (v.exp < now) pending.delete(k);
    pending.set(state, { operatorId: req.params.id, verifier, exp: now + 600_000 });
    const q = new URLSearchParams({ response_type: 'code', client_id: cfg.clientId, code_challenge: challenge, code_challenge_method: 'S256', redirect_uri: redirectUri, state });
    return { url: `${cfg.authUrl}?${q}` };
  });

  // ── 2. Retour de Garmin ──
  app.get<{ Querystring: { code?: string; state?: string; error?: string } }>('/api/garmin/oauth/callback', async (req, reply) => {
    const back = (status: string, reason?: string) => reply.redirect(`${cfg.publicUrl}/?garmin=${status}${reason ? `&reason=${encodeURIComponent(reason)}` : ''}`);
    const p = req.query.state ? pending.get(req.query.state) : undefined;
    if (req.query.state) pending.delete(req.query.state);
    if (req.query.error) return back('refused', req.query.error);
    if (!p || p.exp < Date.now() || !req.query.code) return back('error', 'Lien expiré, recommence la connexion');
    try {
      const tok = await tokenRequest({ grant_type: 'authorization_code', code: req.query.code, code_verifier: p.verifier, redirect_uri: redirectUri });
      const who = await api<{ userId: string }>(tok.accessToken, '/wellness-api/rest/user/id');
      const garminUserId = who.body?.userId;
      if (!garminUserId) throw new GarminHttpError(502, 'Identifiant Garmin introuvable');
      const perms = await api<string[] | { permissions: string[] }>(tok.accessToken, '/wellness-api/rest/user/permissions').catch(() => ({ status: 0, body: null }));
      const permissions = Array.isArray(perms.body) ? perms.body : (perms.body?.permissions ?? []);
      // Un compte Garmin = un opérateur : s'il était lié à quelqu'un d'autre, ce lien est coupé
      const other = deviceFor(garminUserId);
      if (other && other.operatorId !== p.operatorId) stopDevice(garminUserId, 'compte relié à un autre profil');
      const tokens: GarminTokens = { operatorId: p.operatorId, garminUserId, permissions, ...tok };
      await vault.set(tokenKey(garminUserId), tokens);

      const now = new Date();
      let device = deviceFor(garminUserId);
      if (!device) {
        // La connexion réelle remplace une éventuelle montre Garmin simulée
        for (const d of store.devices) if (d.operatorId === p.operatorId && d.provider === 'garmin' && d.active && !d.link) d.active = false;
        device = {
          id: uid('dev'),
          operatorId: p.operatorId,
          provider: 'garmin',
          kind: 'watch',
          model: 'Garmin · Connect',
          pairedAt: now.toISOString(),
          calibrationEndsAt: new Date(now.getTime() + 7 * 86_400_000).toISOString(),
          lastSyncAt: null,
          active: true,
          link: 'garmin_health',
          externalId: garminUserId,
        } satisfies Device;
        store.devices.push(device);
        store.events.push({ id: uid('evt'), operatorId: p.operatorId, at: now.toISOString(), kind: 'device_paired', title: 'Montre Garmin connectée · les données arrivent à chaque synchro de la montre', addedBy: { role: 'operator', userId: p.operatorId } });
      }
      store.audit.push({ id: uid('aud'), at: now.toISOString(), actorId: p.operatorId, actorRole: 'operator', operatorId: p.operatorId, action: 'garmin.connect', summary: `Compte Garmin connecté (autorisations : ${permissions.join(', ') || 'non communiquées'})` });
      changed(p.operatorId);
      requestBackfill(tokens).catch(() => undefined);
      return back('connected');
    } catch (e) {
      log(`Garmin : échec de connexion · ${(e as Error).message}`);
      return back('error', (e as Error).message);
    }
  });

  // ── 3. Notifications Garmin (un seul point d'entrée pour tous les types) ──
  app.post<{ Params: { token: string }; Body: Record<string, unknown> }>('/api/garmin/webhooks/:token', async (req, reply) => {
    if (!sameSecret(req.params.token, cfg.webhookToken)) return reply.code(404).send();
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    let accepted = 0;
    for (const [type, list] of Object.entries(body)) {
      if (!Array.isArray(list)) continue;
      const byUser = new Map<string, Array<Record<string, unknown>>>();
      for (const e of list as Array<Record<string, unknown>>) {
        const u = typeof e?.userId === 'string' ? e.userId : null;
        if (!u) continue;
        byUser.set(u, [...(byUser.get(u) ?? []), e]);
      }
      for (const [garminUserId, entries] of byUser) {
        queue.push(`garmin:${type}`, { type, garminUserId, entries });
        accepted += entries.length;
      }
    }
    // Garmin attend un 200 rapide : le traitement se fait ensuite, avec reprise en cas d'échec
    return reply.code(200).send({ accepted });
  });

  async function purgeExternalIds(garminUserIds: string[]) {
    for (const gid of garminUserIds) {
      try {
        const t = await validToken(gid);
        await api(t.accessToken, '/wellness-api/rest/user/registration', { method: 'DELETE' });
      } catch (e) {
        log(`Garmin : désinscription distante impossible · ${(e as Error).message}`);
      }
      await vault.delete(tokenKey(gid));
    }
  }

  // ── 4. Déconnexion depuis l'app ──
  app.delete<{ Params: { id: string } }>('/api/operators/:id/garmin', async (req, reply) => {
    if (!guard(req, reply, req.params.id, 'profile:write', 'Déconnexion Garmin')) return;
    const devices = store.devices.filter((d) => d.operatorId === req.params.id && d.link === 'garmin_health' && d.active && d.externalId);
    await purgeExternalIds(devices.map((d) => d.externalId!));
    for (const d of devices) stopDevice(d.externalId!, "depuis l'app");
    return { disconnected: devices.length };
  });

  log(`Garmin entreprise activé · URL de retour OAuth : ${redirectUri} · URL des notifications : ${cfg.publicUrl}/api/garmin/webhooks/<GARMIN_WEBHOOK_TOKEN>`);
  return { queue, validToken, pending, purgeExternalIds };
}
