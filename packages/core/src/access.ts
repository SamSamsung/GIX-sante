/**
 * Contrôle d'accès strict par rôle (RBAC + règles d'appartenance).
 *  - operator : uniquement ses propres données.
 *  - doc      : ses opérateurs rattachés ET seulement si le consentement est actif. Chaque lecture est journalisée.
 *  - chief    : (v2) tendances agrégées/anonymisées de son équipe, jamais de donnée individuelle.
 */
import type { DataStore } from './store';
import type { Consent, ConsentScope, Role, ScoreKey } from './types';

export const ALL_CONSENT_SCOPES: ConsentScope[] = ['sleep', 'activity', 'heart', 'nutrition', 'glucose', 'pain', 'injuries'];

export type Permission =
  | 'dashboard:read'
  | 'checkin:write'
  | 'hydration:write'
  | 'meal:write'
  | 'layout:write'
  | 'score:read'
  | 'injury:write'
  | 'plan:write'
  | 'event:write'
  | 'calendar:write'
  | 'alerts:read'
  | 'accesslog:read'
  | 'export:read'
  | 'account:delete'
  | 'consent:write'
  | 'history:write'
  | 'profile:write'
  | 'team:trends:read';

export const ROLE_PERMISSIONS: Record<Role, Permission[]> = {
  operator: ['dashboard:read', 'checkin:write', 'hydration:write', 'meal:write', 'layout:write', 'score:read', 'injury:write', 'event:write', 'calendar:write', 'history:write', 'profile:write', 'accesslog:read', 'export:read', 'account:delete', 'consent:write'],
  // Le Doc peut tout renseigner et corriger (synchronisation Doc ↔ opérateur), sauf la mise en page et le consentement.
  doc: ['dashboard:read', 'score:read', 'checkin:write', 'hydration:write', 'meal:write', 'history:write', 'injury:write', 'plan:write', 'event:write', 'calendar:write', 'alerts:read', 'accesslog:read'],
  chief: ['team:trends:read'],
};

export interface Actor {
  userId: string;
  role: Role;
}

export type AccessDecision = { ok: true; audit: boolean; scope?: ConsentScope[] } | { ok: false; status: 401 | 403 | 404; reason: string };

/** Consentement actif d'un opérateur pour un médecin donné. */
export function activeConsent(store: DataStore, operatorId: string, docId: string): Consent | undefined {
  return store.consents.find((c) => c.operatorId === operatorId && c.docId === docId && !c.revokedAt);
}

/** Vérifie si un périmètre de consentement autorise la lecture d'un score. */
export function scopeAllowsScore(scope: ConsentScope[] | undefined, key: ScoreKey): boolean {
  if (!scope) return true;
  if (key === 'sommeil') return scope.includes('sleep');
  if (key === 'forme') return scope.includes('activity') || scope.includes('heart');
  if (key === 'douleur') return scope.includes('pain') || scope.includes('injuries');
  if (key === 'nutrition') return scope.includes('nutrition');
  return scope.length > 0;
}

export function canAccessOperator(store: DataStore, actor: Actor, operatorId: string, perm: Permission): AccessDecision {
  if (!ROLE_PERMISSIONS[actor.role].includes(perm)) return { ok: false, status: 403, reason: `Le rôle ${actor.role} n'a pas la permission ${perm}` };
  if (actor.role === 'operator') return actor.userId === operatorId ? { ok: true, audit: false } : { ok: false, status: 403, reason: 'Accès limité à tes propres données' };
  if (actor.role === 'doc') {
    const profile = store.profiles.find((p) => p.userId === operatorId);
    if (!profile || profile.docId !== actor.userId) return { ok: false, status: 404, reason: 'Opérateur non rattaché' };
    const consent = activeConsent(store, operatorId, actor.userId);
    if (!consent) return { ok: false, status: 403, reason: 'Consentement absent ou révoqué' };
    return { ok: true, audit: true, scope: consent.scope };
  }
  // chief : jamais d'accès individuel
  return { ok: false, status: 403, reason: 'Le rôle chef ne voit que des tendances agrégées' };
}

/** Seuil minimal d'agrégation pour les tendances « chef » (k-anonymat). */
export const CHIEF_MIN_GROUP_SIZE = 5;
