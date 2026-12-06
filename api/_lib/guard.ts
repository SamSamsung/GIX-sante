/**
 * Protection légère des fonctions Vercel (IA repas, synchro Garmin personnelle) :
 *  - Si `GIX_VERCEL_API_TOKEN` est défini côté Vercel, toute requête doit fournir ce jeton
 *    (`Authorization: Bearer <token>` ou `X-Gix-Token`).
 *  - Limitation de débit par adresse IP en mémoire (fenêtre glissante) pour protéger les quotas API.
 *  - Lecture sécurisée du corps JSON (évite une 500 sur JSON invalide).
 */
import { timingSafeEqual } from 'node:crypto';

export interface VercelReq {
  method?: string;
  body?: unknown;
  query?: Record<string, string | string[] | undefined>;
  headers?: Record<string, string | string[] | undefined>;
}

export interface VercelRes {
  status: (code: number) => VercelRes;
  json: (body: unknown) => void;
  setHeader: (k: string, v: string) => void;
}

const buckets = new Map<string, number[]>();

const oneHeader = (h: Record<string, string | string[] | undefined> | undefined, name: string) => {
  const v = h?.[name] ?? h?.[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
};

function sameSecret(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Applique les en-têtes de sécurité, le contrôle optionnel de jeton et la limite de débit. Renvoie false si la réponse a déjà été envoyée. */
export function guardVercel(req: VercelReq, res: VercelRes, opts: { maxPerMin: number; scope: string }): boolean {
  res.setHeader('cache-control', 'no-store');
  res.setHeader('x-content-type-options', 'nosniff');

  const requiredToken = process.env.GIX_VERCEL_API_TOKEN?.trim();
  if (requiredToken) {
    const auth = oneHeader(req.headers, 'authorization');
    const supplied = auth?.startsWith('Bearer ') ? auth.slice(7).trim() : oneHeader(req.headers, 'x-gix-token')?.trim() ?? '';
    if (!supplied || !sameSecret(supplied, requiredToken)) {
      res.status(401).json({ error: 'unauthorized', message: 'Authentification requise' });
      return false;
    }
  }

  const forwarded = oneHeader(req.headers, 'x-forwarded-for') ?? 'unknown';
  const ip = forwarded.split(',')[0].trim() || 'unknown';
  const key = `${opts.scope}:${ip}`;
  const now = Date.now();
  const recent = (buckets.get(key) ?? []).filter((t) => now - t < 60_000);
  if (recent.length >= opts.maxPerMin) {
    res.setHeader('retry-after', '60');
    res.status(429).json({ error: 'rate_limited', message: 'Trop de requêtes, réessaie dans une minute' });
    return false;
  }
  recent.push(now);
  buckets.set(key, recent);
  if (buckets.size > 2000) {
    for (const [k, ts] of buckets) if (!ts.some((t) => now - t < 60_000)) buckets.delete(k);
  }
  return true;
}

export function parseJsonBody(body: unknown): { ok: true; value: unknown } | { ok: false } {
  if (typeof body !== 'string') return { ok: true, value: body };
  try {
    return { ok: true, value: JSON.parse(body) };
  } catch {
    return { ok: false };
  }
}
