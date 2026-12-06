/**
 * Règles d'alertes pour le médecin (calculées à la volée, jamais montrées comme un reproche à l'opérateur).
 * Niveaux : `act` (à traiter) > `watch` (à surveiller) > `info`.
 */
import { activeConsent, scopeAllowsScore } from './access';
import { buildContext, type OpContext } from './context';
import { addDays, daysBetween, hoursSince, mean } from './util';
import { scoresForDate, activeInjuries } from './scoring';
import type { DataStore } from './store';
import type { Alert, AlertLevel, ScoreKey } from './types';
import { ZONE_LABELS } from './services';
import { computeDocUnread } from './unread';

export const ALERT_RANK: Record<AlertLevel, number> = { act: 3, watch: 2, info: 1 };

export function computeAlerts(store: DataStore, operatorId: string, now = new Date(), existingCtx?: OpContext): Alert[] {
  const ctx = existingCtx ?? buildContext(store, operatorId, now);
  const today = ctx.today;
  const out: Alert[] = [];
  const push = (kind: Alert['kind'], level: AlertLevel, title: string, detail: string, since: string) =>
    out.push({ id: `${operatorId}_${kind}`, operatorId, kind, level, title, detail, since });

  // 1. Absence de données : pas de synchro montre ET aucune saisie
  const syncH = hoursSince(ctx.lastWatchSync, now);
  const lastManual = [...store.checkins, ...store.meals, ...store.hydration]
    .filter((x) => x.operatorId === operatorId)
    .map((x) => x.at)
    .sort()
    .at(-1);
  const manualH = hoursSince(lastManual, now);
  const silentH = Math.min(syncH, manualH);
  if (syncH >= 48) {
    const days = Math.floor(syncH / 24);
    push('no_data', silentH >= 48 ? 'act' : 'watch', `Aucune synchro depuis ${days} jours`, silentH >= 48 ? 'Ni montre ni saisie : période sans données (facteur de risque).' : 'Montre muette, mais des saisies manuelles continuent.', ctx.lastWatchSync ?? now.toISOString());
  } else if (syncH >= 30) push('no_data', 'info', 'Synchro en retard', `Dernière synchro il y a ${Math.round(syncH)} h.`, ctx.lastWatchSync!);

  // 2. Score en chute : Santé du jour ≥ 15 points sous sa moyenne 7 jours
  const cur = scoresForDate(ctx, today).sante.value;
  const prev = Array.from({ length: 7 }, (_, i) => scoresForDate(ctx, addDays(today, -(i + 1))).sante.value).filter((v): v is number => v !== null);
  if (cur !== null && prev.length >= 4) {
    const m = mean(prev);
    if (m - cur >= 15) push('score_drop', 'watch', `Santé en chute : ${cur} (moy. ${Math.round(m)})`, 'Baisse marquée par rapport aux 7 derniers jours.', now.toISOString());
  }

  // 3. Douleur qui persiste : même zone ≥ 3/5 sur au moins 3 déclarations en 5 jours, ou toute douleur ≥ 7 jours sans blessure saisie
  const recent = ctx.checkins.filter((c) => daysBetween(c.date, today) <= 5);
  const counts = new Map<string, number>();
  for (const c of recent) for (const p of c.pains) if (p.intensity >= 3) counts.set(p.zone, (counts.get(p.zone) ?? 0) + 1);
  const injuredZones = new Set(activeInjuries(ctx, today).map((i) => i.zone));
  for (const [zone, n] of counts) {
    if (n >= 3) push('persistent_pain', injuredZones.has(zone as never) ? 'watch' : 'act', `Douleur persistante : ${ZONE_LABELS[zone as keyof typeof ZONE_LABELS]}`, `${n} déclarations ≥ 3/5 sur 5 jours${injuredZones.has(zone as never) ? ' (blessure suivie)' : ', sans blessure enregistrée'}.`, now.toISOString());
  }
  const week = ctx.checkins.filter((c) => daysBetween(c.date, today) <= 7);
  for (const zone of new Set(week.flatMap((c) => c.pains.map((p) => p.zone)))) {
    const dates = week.filter((c) => c.pains.some((p) => p.zone === zone)).map((c) => c.date).sort();
    if (!injuredZones.has(zone) && !counts.has(zone) && dates.length >= 2 && daysBetween(dates[0], dates.at(-1)!) >= 6)
      push('persistent_pain', 'watch', `Douleur récurrente : ${ZONE_LABELS[zone]}`, 'Signalée sur plus de 6 jours, sans blessure enregistrée.', now.toISOString());
  }

  // 4. Rééducation non suivie : 2 jours consécutifs sans exercice pendant une phase en cours
  for (const plan of ctx.plans) {
    const injury = store.injuries.find((i) => i.id === plan.injuryId);
    const current = plan.phases.find((p) => p.status === 'current');
    if (!injury || injury.status !== 'active' || !current || !current.exerciseIds.length) continue;
    const missed = [1, 2].every((i) => {
      const d = addDays(today, -i);
      return d >= current.startDate && !ctx.completions.some((c) => c.date === d);
    });
    if (missed) push('rehab_not_followed', 'watch', 'Rééducation non suivie', `Aucun exercice validé depuis 2 jours (phase « ${current.name} »).`, now.toISOString());
  }

  // 5. Consentement révoqué (uniquement si aucun consentement actif n'est en place)
  const hasActive = store.consents.some((c) => c.operatorId === operatorId && !c.revokedAt);
  if (!hasActive && store.consents.some((c) => c.operatorId === operatorId && c.revokedAt)) {
    push('consent_revoked', 'info', 'Partage révoqué', 'L’opérateur a retiré son consentement.', now.toISOString());
  }

  return out.sort((a, b) => ALERT_RANK[b.level] - ALERT_RANK[a.level]);
}

/** Opérateurs rattachés au médecin ayant retiré leur consentement (aucune donnée de santé exposée). */
export function docRevokedOperators(store: DataStore, docId: string) {
  return store.profiles
    .filter((p) => p.docId === docId && !activeConsent(store, p.userId, docId))
    .map((p) => {
      const user = store.users.find((u) => u.id === p.userId);
      const revoked = store.consents.find((c) => c.operatorId === p.userId && c.docId === docId && c.revokedAt);
      if (!user || !revoked?.revokedAt) return null;
      return { id: user.id, firstName: user.firstName, lastName: user.lastName, callsign: user.callsign, revokedAt: revoked.revokedAt };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);
}

/** Vue d'ensemble du Doc : ses opérateurs, triés par niveau d'alerte, filtrés selon le périmètre consenti. */
export function docOverview(store: DataStore, docId: string, now = new Date()) {
  return store.profiles
    .filter((p) => p.docId === docId && !!activeConsent(store, p.userId, docId))
    .map((p) => {
      const consent = activeConsent(store, p.userId, docId)!;
      const scope = consent.scope;
      const user = store.users.find((u) => u.id === p.userId)!;
      const ctx = buildContext(store, p.userId, now);
      const today = ctx.today;
      const scores = scoresForDate(ctx, today);
      const alerts = computeAlerts(store, p.userId, now, ctx).filter((a) => {
        if (a.kind === 'persistent_pain') return scope.includes('pain');
        if (a.kind === 'rehab_not_followed') return scope.includes('injuries');
        return true;
      });
      const injury = scope.includes('injuries') ? activeInjuries(ctx, today)[0] : undefined;
      const nextCheckup = store.calendar
        .filter((c) => c.operatorId === p.userId && (c.kind === 'checkup' || c.kind === 'staff') && c.start >= now.toISOString())
        .sort((a, b) => a.start.localeCompare(b.start))[0];
      return {
        operator: { id: user.id, firstName: user.firstName, lastName: user.lastName, callsign: user.callsign },
        scope,
        scores: Object.fromEntries(
          (Object.entries(scores) as Array<[ScoreKey, (typeof scores)[ScoreKey]]>).map(([k, v]) => [
            k,
            scopeAllowsScore(scope, k)
              ? { value: v.value, confidence: v.confidence.level, provisional: v.provisional }
              : { value: null, confidence: 'none', provisional: false },
          ]),
        ),
        alerts,
        level: alerts[0]?.level ?? null,
        lastSync: ctx.lastWatchSync,
        injury: injury ? { id: injury.id, label: injury.label } : null,
        nextCheckup: nextCheckup ? { title: nextCheckup.title, start: nextCheckup.start } : null,
        unread: computeDocUnread(store, docId, p.userId, now),
      };
    })
    .sort((a, b) => (b.level ? ALERT_RANK[b.level] : 0) - (a.level ? ALERT_RANK[a.level] : 0) || b.alerts.length - a.alerts.length);
}
