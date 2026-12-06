import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Actor, Role } from '@gix/core';

/**
 * Authentification — point de branchement de l'annuaire interne de l'entreprise.
 *  - GIX_AUTH=demo (défaut) : jetons signés HMAC émis par /api/auth/demo (prototype).
 *  - GIX_AUTH=proxy : l'authentification est faite en amont par le SSO interne (reverse proxy :
 *    Keycloak, ADFS, LDAP…) qui transmet l'identité dans des en-têtes de confiance
 *    (X-Auth-User, X-Auth-Role). Si GIX_PROXY_SECRET est défini, l'en-tête X-Proxy-Secret est exigé.
 * Voir docs/06-integration-interne.md.
 */
const SECRET = process.env.GIX_TOKEN_SECRET ?? randomBytes(32).toString('hex');
const TTL_MS = 12 * 3600 * 1000;

export type TokenScope = 'session' | 'calendar' | 'events';

const b64 = (s: string) => Buffer.from(s).toString('base64url');
const sign = (body: string) => createHmac('sha256', SECRET).update(body).digest('base64url');

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function issueScopedToken(actor: Actor, scope: TokenScope, ttlMs = TTL_MS, subjectId?: string) {
  const body = b64(JSON.stringify({ ...actor, scope, ...(subjectId ? { sub: subjectId } : {}), exp: Date.now() + ttlMs }));
  return `${body}.${sign(body)}`;
}

export function verifyScopedToken(token: string | undefined, expectedScope: TokenScope, expectedSubject?: string): Actor | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  if (!body || !sig || !safeEqual(sign(body), sig)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString()) as Actor & { exp: number; role: Role; scope?: TokenScope; sub?: string };
    if (typeof p.exp !== 'number' || p.exp < Date.now()) return null;
    if ((p.scope ?? 'session') !== expectedScope) return null;
    if (expectedSubject && p.sub !== expectedSubject) return null;
    if (typeof p.userId !== 'string' || (p.role !== 'operator' && p.role !== 'doc' && p.role !== 'chief')) return null;
    return { userId: p.userId, role: p.role };
  } catch {
    return null;
  }
}

export function issueToken(actor: Actor) {
  return issueScopedToken(actor, 'session', TTL_MS);
}

export function verifyToken(token: string | undefined): Actor | null {
  return verifyScopedToken(token, 'session');
}

export type AuthMode = 'demo' | 'proxy';
export const authMode = (): AuthMode => (process.env.GIX_AUTH === 'proxy' ? 'proxy' : 'demo');

/** Identité transmise par le SSO interne (mode proxy), avec contrôle optionnel de GIX_PROXY_SECRET. */
export function actorFromProxyHeaders(headers: Record<string, string | string[] | undefined>, env = process.env): Actor | null {
  const secret = env.GIX_PROXY_SECRET?.trim();
  if (secret) {
    const supplied = headers[(env.GIX_PROXY_SECRET_HEADER ?? 'x-proxy-secret').toLowerCase()];
    if (typeof supplied !== 'string' || !safeEqual(supplied, secret)) return null;
  }
  const user = headers[(env.GIX_AUTH_USER_HEADER ?? 'x-auth-user').toLowerCase()];
  const role = headers[(env.GIX_AUTH_ROLE_HEADER ?? 'x-auth-role').toLowerCase()];
  if (typeof user !== 'string' || !user.trim() || typeof role !== 'string') return null;
  if (role !== 'operator' && role !== 'doc' && role !== 'chief') return null;
  return { userId: user.trim(), role };
}
