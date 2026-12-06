/**
 * Rappels intelligents : peu fréquents (3 par jour au maximum par défaut, réglable), ton « coach »,
 * jamais culpabilisants. Calculés à la volée ; affichés dans l'app et, si l'opérateur l'autorise,
 * envoyés en notification locale par la PWA (le push serveur viendra avec l'hébergement HDS).
 */
import { buildContext, type OpContext } from './context';
import { estimateHydration } from './hydration';
import type { DataStore } from './store';
import { addDays, hoursSince, localHour, toISODate } from './util';
import { findExercise } from './rehab';

export type ReminderKind = 'checkup_soon' | 'sync_48h' | 'post_session' | 'rehab_today' | 'checkup_tomorrow' | 'hydration' | 'meal_photo';

export interface Reminder {
  id: string; // stable sur la journée (pour ne notifier qu'une fois)
  kind: ReminderKind;
  title: string;
  body: string;
  priority: number;
  action?: 'checkin' | 'drink' | 'meal' | 'recup' | 'agenda';
}

const PRIORITY: Record<ReminderKind, number> = {
  checkup_soon: 10,
  sync_48h: 9,
  post_session: 8,
  rehab_today: 7,
  checkup_tomorrow: 6,
  hydration: 5,
  meal_photo: 4,
};

const fmtTime = (iso: string, timeZone?: string) =>
  new Date(iso).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', ...(timeZone ? { timeZone } : {}) });

export function computeReminders(store: DataStore, operatorId: string, now = new Date(), existingCtx?: OpContext): Reminder[] {
  const ctx = existingCtx ?? buildContext(store, operatorId, now);
  const { notifications, timeZone } = ctx.profile;
  if (!notifications.enabled || notifications.maxPerDay <= 0) return [];
  const h = localHour(now, timeZone);
  if (h < 7 || h >= 22) return []; // jamais la nuit
  const today = ctx.today;
  const out: Reminder[] = [];
  const add = (kind: ReminderKind, key: string, title: string, body: string, action?: Reminder['action']) =>
    out.push({ id: `${today}:${kind}:${key}`, kind, title, body, priority: PRIORITY[kind], action });

  // Rendez-vous : la veille (à partir de 18 h) et dans l'heure
  for (const c of store.calendar.filter((x) => x.operatorId === operatorId && (x.kind === 'checkup' || x.kind === 'staff'))) {
    const mins = (new Date(c.start).getTime() - now.getTime()) / 60_000;
    if (mins > 0 && mins <= 60) add('checkup_soon', c.id, `${c.title} à ${fmtTime(c.start, timeZone)}`, c.location ? `Rendez-vous : ${c.location}.` : 'C’est dans moins d’une heure.', 'agenda');
    else if (toISODate(new Date(c.start), timeZone) === addDays(today, 1) && h >= 18) add('checkup_tomorrow', c.id, `Demain ${fmtTime(c.start, timeZone)} : ${c.title}`, 'Pense à le garder en tête.', 'agenda');
  }

  // Montre muette depuis 48 h
  const syncH = hoursSince(ctx.lastWatchSync, now);
  if (ctx.lastWatchSync && syncH >= 48) add('sync_48h', 'watch', 'Ta montre ne s’est pas synchronisée depuis 48 h', 'Ouvre l’app de ta montre deux minutes, ça repart tout seul.');

  // Ressenti après séance
  const done = new Set(ctx.checkins.map((c) => c.activityId).filter(Boolean));
  const last = (ctx.activities.get(today) ?? [])
    .map((a) => ({ a, end: new Date(a.start).getTime() + a.durationMin * 60_000 }))
    .filter((x) => x.end <= now.getTime() && !done.has(x.a.id))
    .sort((x, y) => y.end - x.end)[0];
  if (last) add('post_session', last.a.id, `Comment tu te sens après « ${last.a.label} » ?`, '10 secondes pour noter ton ressenti.', 'checkin');

  // Exercice de rééducation du jour (à partir de 17 h, s'il n'est pas fait)
  const plan = ctx.plans.find((p) => store.injuries.some((i) => i.id === p.injuryId && i.status === 'active'));
  const phase = plan?.phases.find((p) => p.status === 'current');
  if (phase && h >= 17 && !ctx.completions.some((c) => c.date === today)) {
    const minutes = phase.exerciseIds.reduce((s, id) => s + (findExercise(id)?.sets ?? 3) * 2, 0);
    add('rehab_today', phase.id, 'Ta séance de Récup du jour', `${phase.exerciseIds.length} exercices, environ ${minutes} min. Phase « ${phase.name} ».`, 'recup');
  }

  // Hydratation : forte chaleur ou séance récente, et retard sur l'objectif
  const hyd = estimateHydration(ctx, today);
  const frac = Math.min(1, Math.max(0, (h - 7) / 14));
  const recentSession = (ctx.activities.get(today) ?? []).some((a) => {
    const end = new Date(a.start).getTime() + a.durationMin * 60_000;
    return end <= now.getTime() && now.getTime() - end < 2 * 3_600_000;
  });
  if ((hyd.hot || recentSession) && hyd.drunkMl < hyd.drinkTargetMl * frac * 0.7)
    add('hydration', hyd.hot ? 'heat' : 'session', hyd.hot ? `Il fait ${Math.round(hyd.ambientTempC ?? 30)} °C : pense à boire` : 'Après ta séance, une boisson ?', `À boire aujourd’hui : ${(hyd.drinkTargetMl / 1000).toFixed(1).replace('.', ',')} L.`, 'drink');

  // Photo du déjeuner (après 13 h 30, si aucun repas noté)
  if (h >= 13.5 && h < 16 && !(ctx.meals.get(today)?.length)) add('meal_photo', 'lunch', 'Une photo de ton déjeuner ?', 'Ça aide à calculer tes protéines du jour.', 'meal');

  return out.sort((a, b) => b.priority - a.priority).slice(0, notifications.maxPerDay);
}
