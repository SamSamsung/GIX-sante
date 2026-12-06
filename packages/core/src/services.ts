/**
 * Commandes (toutes les écritures) et lectures partagées par l'API REST et le mode démo hors-ligne.
 * Opérateur et Doc passent par le même `dispatch` : mêmes données, mêmes règles, et chaque écriture
 * est tracée dans le journal des actions (`store.audit`), avec la valeur d'origine en cas de correction.
 */
import { ALL_CONSENT_SCOPES, canAccessOperator, scopeAllowsScore, type Actor, type Permission } from './access';
import { buildContext } from './context';
import { findExercise, generateReturnPlan, planCalendarItems } from './rehab';
import { DEFAULT_PERSONAL, GOALS } from './goals';
import { mockGarminPayloads, mockOuraPayloads, mockPolarPayloads, mockWhoopPayloads, providers } from './providers';
import { ingest } from './store';
import { CATEGORY_LABELS, DEFAULT_SOURCES } from './sources';
import { factorsFor, fmtFactor, learnModels, NORM_METRICS, PROVIDER_DEFAULTS } from './normalization';
import { calibrationStatus } from './calibration';
import { mockAppleHealthFirst } from './pairing';
import { SCORE_META, scoreHistory } from './scoring';
import type { DataStore } from './store';
import type {
  Activity,
  Author,
  BodyZone,
  CalendarItem,
  CheckIn,
  Consent,
  ConsentScope,
  Device,
  Goal,
  PersonalInfo,
  ProviderId,
  SourceCategory,
  SeenArea,
  Factor,
  NormMetric,
  DrinkPreset,
  EditInfo,
  Injury,
  ISODate,
  Meal,
  MealItem,
  PainReport,
  ScoreKey,
  SleepSession,
  WeightEntry,
  WidgetPref,
} from './types';
import { addDays, atTime, clamp, hashString, rng, round, toISODate, uid } from './util';

// ───────────────────────── Commandes ─────────────────────────

export interface MealItemInput {
  id?: string;
  name: string;
  emoji?: string;
  grams: number;
  proteinG: number;
  carbsG: number;
  fatG: number;
  kcal: number;
  glycemicIndex?: number;
  removed?: boolean;
}

export type Command =
  | { type: 'drink.add'; presetId: string }
  | { type: 'drink.update'; id: string; ml: number; label?: string; electrolytes?: boolean }
  | { type: 'drink.delete'; id: string }
  | { type: 'drinks.setPresets'; presets: DrinkPreset[] }
  | { type: 'checkin.submit'; activityId?: string; mood?: 1 | 2 | 3 | 4 | 5; pains: PainReport[]; noPain?: boolean }
  | { type: 'pain.add'; pains: PainReport[]; at?: string; note?: string }
  | { type: 'checkin.update'; id: string; pains: PainReport[]; mood?: 1 | 2 | 3 | 4 | 5 | null }
  | { type: 'checkin.delete'; id: string }
  | { type: 'sleep.update'; id: string; start: string; end: string; wakeFeeling?: 1 | 2 | 3 | 4 | 5 | null }
  | { type: 'sleep.add'; start: string; end: string; nap: boolean; wakeFeeling?: 1 | 2 | 3 | 4 | 5 }
  | { type: 'sleep.delete'; id: string }
  | { type: 'activity.add'; start: string; durationMin: number; activityType: Activity['type']; label: string; rpe: number }
  | { type: 'activity.update'; id: string; durationMin?: number; rpe?: number; label?: string; activityType?: Activity['type'] }
  | { type: 'activity.delete'; id: string }
  | { type: 'steps.update'; date: ISODate; steps: number }
  | { type: 'meal.add'; label: string; at?: string; items: MealItemInput[]; source: 'photo' | 'manual'; analyzer: 'internal_ai' | 'claude' | 'mock' | 'database'; emoji?: string }
  | { type: 'meal.update'; id: string; label?: string; items: MealItemInput[] }
  | { type: 'meal.delete'; id: string }
  | { type: 'layout.set'; layout: WidgetPref[] }
  | { type: 'injury.add'; zone: BodyZone; label: string; severity: 1 | 2 | 3; occurredOn: ISODate }
  | { type: 'injury.resolve'; id: string }
  | { type: 'event.add'; kind: 'instruction' | 'note'; title: string; detail?: string }
  | { type: 'calendar.add'; kind: 'checkup' | 'staff' | 'training'; title: string; start: string; durationMin: number; location?: string }
  | { type: 'consent.revoke' }
  | { type: 'consent.grant'; scope?: ConsentScope[] }
  | { type: 'consent.setScope'; scope: ConsentScope[] }
  | { type: 'profile.update'; personal?: Partial<PersonalInfo>; goal?: Partial<Pick<Goal, 'type' | 'pace' | 'targetWeightKg'>>; timeZone?: string }
  | { type: 'weight.add'; weightKg: number; bodyFatPct?: number; date?: ISODate }
  | { type: 'notifications.update'; enabled: boolean; maxPerDay: number }
  | { type: 'onboarding.complete'; personal: PersonalInfo; goal: Pick<Goal, 'type' | 'pace' | 'targetWeightKg'>; provider: ProviderId | 'none'; layout: WidgetPref[]; consent: Consent['scope']; timeZone?: string }
  | { type: 'data.erase' }
  | { type: 'exercise.complete'; exerciseId: string; painAfter: 0 | 1 | 2 | 3 | 4 | 5 }
  | { type: 'plan.shiftPhase'; planId: string; phaseId: string; days: number }
  | { type: 'plan.setPhaseExercises'; planId: string; phaseId: string; exerciseIds: string[] }
  | { type: 'device.pair'; provider: ProviderId; model?: string }
  | { type: 'device.remove'; id: string }
  /** Données tirées du fournisseur par le serveur (synchro réelle) : ingérées comme un webhook. */
  | { type: 'device.sync'; id: string; payloadType: string; payload: unknown }
  | { type: 'device.recalibrate'; id: string }
  | { type: 'sources.set'; category: SourceCategory; source: 'auto' | string }
  | { type: 'seen.mark'; area: SeenArea }
  | { type: 'doc.markSeen' };

const PERM: Record<Command['type'], Permission> = {
  'drink.add': 'hydration:write',
  'drink.update': 'history:write',
  'drink.delete': 'history:write',
  'drinks.setPresets': 'hydration:write',
  'checkin.submit': 'checkin:write',
  'pain.add': 'checkin:write',
  'checkin.update': 'history:write',
  'checkin.delete': 'history:write',
  'sleep.update': 'history:write',
  'sleep.add': 'history:write',
  'sleep.delete': 'history:write',
  'activity.add': 'history:write',
  'activity.update': 'history:write',
  'activity.delete': 'history:write',
  'steps.update': 'history:write',
  'meal.add': 'meal:write',
  'meal.update': 'history:write',
  'meal.delete': 'history:write',
  'layout.set': 'layout:write',
  'injury.add': 'injury:write',
  'injury.resolve': 'injury:write',
  'event.add': 'event:write',
  'calendar.add': 'calendar:write',
  'consent.revoke': 'consent:write',
  'consent.grant': 'consent:write',
  'consent.setScope': 'consent:write',
  'profile.update': 'profile:write',
  'weight.add': 'profile:write',
  'notifications.update': 'profile:write',
  'onboarding.complete': 'profile:write',
  'data.erase': 'account:delete',
  'exercise.complete': 'checkin:write',
  'plan.shiftPhase': 'plan:write',
  'plan.setPhaseExercises': 'plan:write',
  'device.pair': 'profile:write',
  'device.remove': 'profile:write',
  'device.sync': 'history:write',
  'device.recalibrate': 'profile:write',
  'sources.set': 'profile:write',
  'seen.mark': 'profile:write',
  'doc.markSeen': 'alerts:read',
};

export class CommandError extends Error {
  constructor(
    public status: 400 | 401 | 403 | 404,
    message: string,
  ) {
    super(message);
  }
}

const must = <T>(x: T | undefined, what: string): T => {
  if (!x) throw new CommandError(404, `${what} introuvable`);
  return x;
};

const fmtMin = (m: number) => `${Math.floor(m / 60)} h ${String(Math.round(m % 60)).padStart(2, '0')}`;

/** Point d'entrée unique de toutes les écritures. */
export function dispatch(store: DataStore, actor: Actor, operatorId: string, cmd: Command, now = new Date()): unknown {
  const decision = canAccessOperator(store, actor, operatorId, PERM[cmd.type]);
  if (!decision.ok) throw new CommandError(decision.status, decision.reason);
  const author: Author = { role: actor.role === 'doc' ? 'doc' : 'operator', userId: actor.userId };
  const profile = must(store.profiles.find((p) => p.userId === operatorId), 'Profil');
  const edit = (original: Record<string, unknown>, prev?: EditInfo): EditInfo => ({ by: author, at: now.toISOString(), original: prev?.original ?? original });
  const audit = (summary: string) =>
    store.audit.push({ id: uid('aud'), operatorId, actorId: actor.userId, actorRole: actor.role, action: cmd.type, summary, at: now.toISOString() });
  const mine = <T extends { id: string; operatorId: string }>(xs: T[], id: string, what: string) => must(xs.find((x) => x.id === id && x.operatorId === operatorId), what);
  const docEvent = (title: string, detail?: string) => {
    if (actor.role === 'doc') store.events.push({ id: uid('evt'), operatorId, at: now.toISOString(), kind: 'note', title, detail, addedBy: author });
  };

  switch (cmd.type) {
    // ── Hydratation ──
    case 'drink.add': {
      const d = must(profile.drinks.find((x) => x.id === cmd.presetId), 'Boisson');
      const log = { id: uid('hyd'), operatorId, at: now.toISOString(), ml: d.ml, label: d.label, presetId: d.id, electrolytes: d.electrolytes, origin: 'manual' as const };
      store.hydration.push(log);
      audit(`Boisson ajoutée : ${d.label} (${d.ml} mL)`);
      return log;
    }
    case 'drink.update': {
      const h = mine(store.hydration, cmd.id, 'Boisson');
      h.edited = edit({ ml: h.ml, label: h.label }, h.edited);
      h.ml = clamp(Math.round(cmd.ml), 10, 5000);
      if (cmd.label !== undefined) h.label = cmd.label;
      if (cmd.electrolytes !== undefined) h.electrolytes = cmd.electrolytes;
      audit(`Boisson modifiée : ${h.label ?? 'boisson'} → ${h.ml} mL`);
      return h;
    }
    case 'drink.delete': {
      const h = mine(store.hydration, cmd.id, 'Boisson');
      store.hydration = store.hydration.filter((x) => x !== h);
      audit(`Boisson supprimée : ${h.label ?? 'boisson'} (${h.ml} mL)`);
      return null;
    }
    case 'drinks.setPresets': {
      const clean = cmd.presets
        .filter((p) => p.label.trim() && p.ml > 0)
        .slice(0, 8)
        .map((p) => ({ ...p, id: p.id || uid('drink'), label: p.label.trim().slice(0, 40), ml: clamp(Math.round(p.ml), 10, 5000) }));
      if (!clean.length) throw new CommandError(400, 'Au moins une boisson est nécessaire');
      profile.drinks = clean;
      audit(`Boissons personnalisées : ${clean.map((d) => `${d.label} ${d.ml} mL`).join(', ')}`);
      return clean;
    }

    // ── Ressenti & douleurs ──
    case 'checkin.submit': {
      const activity = cmd.activityId ? mine(store.activities, cmd.activityId, 'Séance') : undefined;
      const c: CheckIn = {
        id: uid('chk'),
        operatorId,
        date: toISODate(now),
        at: now.toISOString(),
        mood: cmd.mood,
        pains: cmd.pains,
        noPain: cmd.noPain ?? cmd.pains.length === 0,
        activityId: activity?.id,
        context: activity ? 'post_session' : 'morning',
        addedBy: author,
      };
      store.checkins.push(c);
      audit(`Ressenti noté${activity ? ` après « ${activity.label} »` : ''}${cmd.pains.length ? ` · ${cmd.pains.map((p) => `${ZONE_LABELS[p.zone]} ${p.intensity}/5`).join(', ')}` : ' · rien à signaler'}`);
      return c;
    }
    case 'pain.add': {
      if (!cmd.pains.length) throw new CommandError(400, 'Choisis au moins une zone');
      const at = cmd.at ? new Date(cmd.at) : now;
      const c: CheckIn = { id: uid('chk'), operatorId, date: toISODate(at), at: at.toISOString(), pains: cmd.pains, context: 'pain_entry', addedBy: author };
      store.checkins.push(c);
      const txt = cmd.pains.map((p) => `${ZONE_LABELS[p.zone]} ${p.intensity}/5`).join(', ');
      audit(`Douleur ajoutée : ${txt}`);
      if (actor.role === 'doc') docEvent(`Douleur ajoutée par le staff : ${txt}`, cmd.note);
      else if (cmd.pains.some((p) => p.intensity >= 3))
        store.events.push({ id: uid('evt'), operatorId, at: at.toISOString(), kind: 'note', title: `Douleur ${txt}`, detail: cmd.note, addedBy: author });
      return c;
    }
    case 'checkin.update': {
      const c = mine(store.checkins, cmd.id, 'Entrée');
      c.edited = edit({ pains: c.pains, mood: c.mood }, c.edited);
      c.pains = cmd.pains;
      c.noPain = cmd.pains.length === 0 && c.context !== 'pain_entry';
      if (cmd.mood !== undefined) c.mood = cmd.mood ?? undefined;
      audit(`Douleurs modifiées (${c.date}) : ${cmd.pains.length ? cmd.pains.map((p) => `${ZONE_LABELS[p.zone]} ${p.intensity}/5`).join(', ') : 'aucune'}`);
      return c;
    }
    case 'checkin.delete': {
      const c = mine(store.checkins, cmd.id, 'Entrée');
      store.checkins = store.checkins.filter((x) => x !== c);
      audit(`Entrée de ressenti supprimée (${c.date})`);
      return null;
    }

    // ── Sommeil ──
    case 'sleep.update': {
      const s = mine(store.sleeps, cmd.id, 'Nuit');
      const start = new Date(cmd.start);
      const end = new Date(cmd.end);
      if (!(end > start) || end.getTime() - start.getTime() > 16 * 3_600_000) throw new CommandError(400, 'Horaires incohérents');
      s.edited = edit({ start: s.start, end: s.end, totals: s.totals, wakeFeeling: s.wakeFeeling }, s.edited);
      rescaleSleep(s, start, end);
      if (cmd.wakeFeeling !== undefined) s.wakeFeeling = cmd.wakeFeeling ?? undefined;
      audit(`${s.nap ? 'Sieste' : 'Nuit'} du ${s.date} corrigée : ${fmtTime(s.start)} → ${fmtTime(s.end)}`);
      return s;
    }
    case 'sleep.add': {
      const start = new Date(cmd.start);
      const end = new Date(cmd.end);
      if (!(end > start)) throw new CommandError(400, 'Horaires incohérents');
      const min = Math.round((end.getTime() - start.getTime()) / 60_000);
      const s: SleepSession = {
        id: uid('slp'),
        operatorId,
        date: toISODate(end),
        start: start.toISOString(),
        end: end.toISOString(),
        segments: [],
        totals: { light: min, deep: 0, rem: 0, awake: 0 },
        stagesUnknown: true,
        nap: cmd.nap,
        wakeFeeling: cmd.wakeFeeling,
        origin: 'manual',
        provider: 'manual',
      };
      // Les nuits mesurées par les capteurs sont conservées ; la saisie manuelle est prioritaire à l'arbitrage
      store.sleeps = store.sleeps.filter((x) => !(x.operatorId === operatorId && x.date === s.date && !!x.nap === cmd.nap && x.provider === 'manual'));
      store.sleeps.push(s);
      audit(`${cmd.nap ? 'Sieste' : 'Nuit'} ajoutée : ${fmtMin(min)}`);
      return s;
    }
    case 'sleep.delete': {
      const s = mine(store.sleeps, cmd.id, 'Nuit');
      store.sleeps = store.sleeps.filter((x) => x !== s);
      audit(`${s.nap ? 'Sieste' : 'Nuit'} du ${s.date} supprimée`);
      return null;
    }

    // ── Séances & activité ──
    case 'activity.add': {
      const start = new Date(cmd.start);
      const a: Activity = {
        id: uid('act'),
        operatorId,
        date: toISODate(start),
        start: start.toISOString(),
        durationMin: clamp(Math.round(cmd.durationMin), 1, 600),
        type: cmd.activityType,
        label: cmd.label.trim() || 'Séance',
        rpe: clamp(Math.round(cmd.rpe), 1, 10),
        load: sessionLoad(cmd.durationMin, cmd.rpe),
        provider: 'manual',
        origin: 'manual',
      };
      store.activities.push(a);
      audit(`Séance ajoutée : ${a.label}, ${a.durationMin} min, effort ${a.rpe}/10`);
      return a;
    }
    case 'activity.update': {
      const a = mine(store.activities, cmd.id, 'Séance');
      a.edited = edit({ durationMin: a.durationMin, rpe: a.rpe, label: a.label, type: a.type, load: a.load }, a.edited);
      const prevDur = a.durationMin;
      if (cmd.durationMin !== undefined) a.durationMin = clamp(Math.round(cmd.durationMin), 1, 600);
      if (cmd.label !== undefined) a.label = cmd.label.trim() || a.label;
      if (cmd.activityType !== undefined) a.type = cmd.activityType;
      if (cmd.rpe !== undefined) {
        a.rpe = clamp(Math.round(cmd.rpe), 1, 10);
        a.load = sessionLoad(a.durationMin, a.rpe);
      } else a.load = round((a.load * a.durationMin) / Math.max(1, prevDur));
      audit(`Séance corrigée : ${a.label}, ${a.durationMin} min${a.rpe ? `, effort ${a.rpe}/10` : ''}`);
      return a;
    }
    case 'activity.delete': {
      const a = mine(store.activities, cmd.id, 'Séance');
      store.activities = store.activities.filter((x) => x !== a);
      audit(`Séance supprimée : ${a.label} (${a.date})`);
      return null;
    }
    case 'steps.update': {
      // Correction = entrée manuelle dédiée (prioritaire à l'arbitrage) ; les mesures des capteurs restent intactes
      const measured = buildContext(store, operatorId, now).dailies.get(cmd.date)?.steps;
      let d = store.dailies.find((x) => x.operatorId === operatorId && x.date === cmd.date && x.provider === 'manual');
      if (!d) {
        d = { operatorId, date: cmd.date, provider: 'manual', origin: 'manual' };
        store.dailies.push(d);
      }
      d.edited = edit({ steps: measured }, d.edited);
      d.steps = clamp(Math.round(cmd.steps), 0, 100_000);
      audit(`Pas du ${cmd.date} corrigés : ${d.steps.toLocaleString('fr-FR')}`);
      return d;
    }

    // ── Nutrition ──
    case 'meal.add': {
      const at = cmd.at ? new Date(cmd.at) : now;
      const items = cmd.items.filter((i) => !i.removed).map(toMealItem);
      if (!items.length) throw new CommandError(400, 'Le repas est vide');
      const meal: Meal = {
        id: uid('meal'),
        operatorId,
        date: toISODate(at),
        at: at.toISOString(),
        label: cmd.label.trim() || mealLabelFor(at),
        photo: { emoji: cmd.emoji ?? items[0].emoji, hue: 0 },
        items,
        origin: cmd.analyzer === 'database' ? 'manual' : 'estimated',
        correctedByOperator: false,
        source: cmd.source,
        analyzer: cmd.analyzer,
        addedBy: author,
      };
      store.meals.push(meal);
      const kcal = Math.round(items.reduce((a, i) => a + i.base.kcal * i.portion, 0));
      audit(`Repas ajouté (${cmd.source === 'photo' ? 'photo' : 'manuel'}) : ${meal.label}, ${kcal} kcal`);
      docEvent(`Repas ajouté par le staff : ${meal.label}`);
      return meal;
    }
    case 'meal.update': {
      const m = mine(store.meals, cmd.id, 'Repas');
      m.edited = edit({ label: m.label, items: m.items }, m.edited);
      if (cmd.label) m.label = cmd.label.trim();
      m.items = cmd.items.map(toMealItem);
      m.correctedByOperator = true;
      audit(`Repas corrigé : ${m.label} (${m.items.filter((i) => !i.removed).map((i) => `${i.name} ${Math.round((i.grams ?? 0) * i.portion)} g`).join(', ')})`);
      return m;
    }
    case 'meal.delete': {
      const m = mine(store.meals, cmd.id, 'Repas');
      store.meals = store.meals.filter((x) => x !== m);
      audit(`Repas supprimé : ${m.label} (${m.date})`);
      return null;
    }

    // ── Réglages ──
    case 'layout.set': {
      const known = new Set(profile.layout.map((w) => w.id));
      const clean = cmd.layout.filter((w) => known.has(w.id));
      for (const w of profile.layout) if (!clean.some((c) => c.id === w.id)) clean.push(w);
      profile.layout = clean;
      audit('Modules du tableau de bord réorganisés');
      return clean;
    }
    case 'consent.revoke': {
      for (const c of store.consents) if (c.operatorId === operatorId && !c.revokedAt) c.revokedAt = now.toISOString();
      audit('Partage avec le staff révoqué');
      return null;
    }

    case 'consent.grant': {
      const scope = cmd.scope?.length ? [...new Set(cmd.scope)] : [...ALL_CONSENT_SCOPES];
      const existing = store.consents.find((c) => c.operatorId === operatorId && c.docId === profile.docId);
      if (existing) {
        existing.revokedAt = null;
        existing.grantedAt = now.toISOString();
        if (cmd.scope?.length) existing.scope = scope;
      } else store.consents.push({ operatorId, docId: profile.docId, scope, grantedAt: now.toISOString(), revokedAt: null, version: '1.0' });
      audit('Partage avec le staff accordé');
      return null;
    }

    case 'consent.setScope': {
      const clean = [...new Set(cmd.scope)].filter((s): s is ConsentScope => ALL_CONSENT_SCOPES.includes(s));
      if (!clean.length) {
        for (const c of store.consents) if (c.operatorId === operatorId && !c.revokedAt) c.revokedAt = now.toISOString();
        audit('Partage avec le staff révoqué (aucune catégorie sélectionnée)');
        return null;
      }
      const existing = store.consents.find((c) => c.operatorId === operatorId && c.docId === profile.docId);
      if (existing) {
        existing.scope = clean;
        existing.revokedAt = null;
        existing.grantedAt = now.toISOString();
      } else {
        store.consents.push({ operatorId, docId: profile.docId, scope: clean, grantedAt: now.toISOString(), revokedAt: null, version: '1.0' });
      }
      audit(`Périmètre de partage mis à jour (${clean.length} catégories)`);
      return clean;
    }

    // ── Mon compte & objectif ──
    case 'profile.update': {
      const before = { ...profile.personal };
      if (cmd.personal) profile.personal = sanitizePersonal({ ...profile.personal, ...cmd.personal });
      if (cmd.timeZone && cmd.timeZone.length <= 64) profile.timeZone = cmd.timeZone;
      if (cmd.goal) {
        const changedType = cmd.goal.type && cmd.goal.type !== profile.goal.type;
        profile.goal = { ...profile.goal, ...cmd.goal, since: changedType ? toISODate(now, profile.timeZone) : profile.goal.since };
      }
      if (cmd.personal && (before.weightKg !== profile.personal.weightKg || before.bodyFatPct !== profile.personal.bodyFatPct)) {
        const entry: WeightEntry = {
          id: uid('wt'),
          operatorId,
          date: toISODate(now, profile.timeZone),
          at: now.toISOString(),
          weightKg: profile.personal.weightKg,
          bodyFatPct: profile.personal.bodyFatPct,
        };
        store.weights.push(entry);
      }
      const changes: string[] = [];
      if (cmd.personal) {
        for (const [k, v] of Object.entries(profile.personal)) if ((before as Record<string, unknown>)[k] !== v) changes.push(`${PERSONAL_LABELS[k] ?? k} : ${String(v)}`);
      }
      if (cmd.goal) changes.push(`objectif : ${GOALS[profile.goal.type].label} (${profile.goal.pace})`);
      audit(`Profil mis à jour${changes.length ? ` · ${changes.join(', ')}` : ''}`);
      return profile;
    }
    case 'weight.add': {
      const weightKg = clamp(round(cmd.weightKg, 1), 40, 180);
      const bodyFatPct = cmd.bodyFatPct === undefined || cmd.bodyFatPct === null ? undefined : clamp(round(cmd.bodyFatPct, 1), 4, 50);
      const date = cmd.date && /^\d{4}-\d{2}-\d{2}$/.test(cmd.date) ? cmd.date : toISODate(now, profile.timeZone);
      const entry: WeightEntry = { id: uid('wt'), operatorId, date, at: now.toISOString(), weightKg, bodyFatPct };
      store.weights.push(entry);
      profile.personal.weightKg = weightKg;
      if (bodyFatPct !== undefined) profile.personal.bodyFatPct = bodyFatPct;
      audit(`Pesée enregistrée : ${weightKg.toString().replace('.', ',')} kg${bodyFatPct !== undefined ? ` · ${bodyFatPct.toString().replace('.', ',')} % MG` : ''}`);
      return entry;
    }
    case 'notifications.update': {
      profile.notifications = { enabled: cmd.enabled, maxPerDay: clamp(Math.round(cmd.maxPerDay), 0, 6) };
      audit(`Rappels ${cmd.enabled ? `activés (${profile.notifications.maxPerDay}/jour max)` : 'désactivés'}`);
      return profile.notifications;
    }
    case 'onboarding.complete': {
      profile.personal = sanitizePersonal(cmd.personal);
      if (cmd.timeZone && cmd.timeZone.length <= 64) profile.timeZone = cmd.timeZone;
      profile.goal = { ...cmd.goal, since: toISODate(now, profile.timeZone) };
      profile.layout = cmd.layout.length ? cmd.layout : profile.layout;
      store.weights.push({
        id: uid('wt'),
        operatorId,
        date: toISODate(now, profile.timeZone),
        at: now.toISOString(),
        weightKg: profile.personal.weightKg,
        bodyFatPct: profile.personal.bodyFatPct,
      });
      if (cmd.provider !== 'none') pairDevice(store, operatorId, cmd.provider, author, now);
      store.consents = store.consents.filter((c) => c.operatorId !== operatorId);
      if (cmd.consent.length) store.consents.push({ operatorId, docId: profile.docId, scope: cmd.consent, grantedAt: now.toISOString(), revokedAt: null, version: '1.0' });
      profile.onboardedAt = now.toISOString();
      audit(`Inscription terminée · objectif ${GOALS[profile.goal.type].label}${cmd.consent.length ? ' · partage accordé' : ' · sans partage'}`);
      return profile;
    }
    case 'data.erase': {
      const keep = <T extends { operatorId: string }>(xs: T[]) => xs.filter((x) => x.operatorId !== operatorId);
      const myDevices = store.devices.filter((d) => d.operatorId === operatorId);
      const myDeviceIds = new Set(myDevices.map((d) => d.id));
      const garminExternalIds = myDevices.filter((d) => d.link === 'garmin_health' && d.externalId).map((d) => d.externalId!);
      store.sleeps = keep(store.sleeps);
      store.dailies = keep(store.dailies);
      store.activities = keep(store.activities);
      store.glucose = keep(store.glucose);
      store.meals = keep(store.meals);
      store.hydration = keep(store.hydration);
      store.checkins = keep(store.checkins);
      store.injuries = keep(store.injuries);
      store.plans = keep(store.plans);
      store.completions = keep(store.completions);
      store.events = keep(store.events);
      store.calendar = keep(store.calendar);
      store.devices = keep(store.devices);
      store.calibrations = store.calibrations.filter((c) => !myDeviceIds.has(c.deviceId));
      store.weights = keep(store.weights);
      store.consents = keep(store.consents);
      store.accessLog = keep(store.accessLog);
      store.audit = keep(store.audit);
      delete store.seen[operatorId];
      for (const map of Object.values(store.docSeen)) delete map[operatorId];
      profile.personal = { ...DEFAULT_PERSONAL };
      profile.goal = { type: 'maintien', pace: 'standard', since: toISODate(now, profile.timeZone) };
      profile.sources = undefined;
      profile.onboardedAt = null;
      audit('Toutes les données ont été supprimées à la demande de l’opérateur');
      return { garminExternalIds };
    }

    // ── Nouveautés vues (pas d'entrée au journal : ce n'est pas une modification de données) ──
    case 'seen.mark': {
      store.seen[operatorId] = { ...(store.seen[operatorId] ?? {}), [cmd.area]: now.toISOString() };
      return store.seen[operatorId];
    }
    case 'doc.markSeen': {
      store.docSeen[actor.userId] = { ...(store.docSeen[actor.userId] ?? {}), [operatorId]: now.toISOString() };
      return store.docSeen[actor.userId];
    }

    // ── Appareils & sources ──
    case 'device.pair': {
      const d = pairDevice(store, operatorId, cmd.provider, author, now, cmd.model);
      audit(`Appareil ajouté : ${d.model} · calibration de 7 jours lancée`);
      return d;
    }
    case 'device.sync': {
      const d = mine(store.devices, cmd.id, 'Appareil');
      if (!d.active) throw new CommandError(400, 'Appareil retiré');
      const batch = ingest(store, d.id, cmd.payloadType, cmd.payload, now);
      return { sleeps: batch.sleeps.length, days: batch.dailies.length, activities: batch.activities.length, lastSyncAt: d.lastSyncAt };
    }
    case 'device.remove': {
      const d = mine(store.devices, cmd.id, 'Appareil');
      d.active = false;
      // Les mesures déjà reçues restent dans l'historique
      if (profile.sources) for (const k of Object.keys(profile.sources) as SourceCategory[]) if (profile.sources[k] === d.id) profile.sources[k] = 'auto';
      audit(`Appareil retiré : ${d.model} (son historique est conservé)`);
      return d;
    }
    case 'device.recalibrate': {
      const d = mine(store.devices, cmd.id, 'Appareil');
      store.calibrations = store.calibrations.filter((c) => c.deviceId !== d.id);
      d.calibrationEndsAt = new Date(now.getTime() + 7 * 86_400_000).toISOString();
      audit(`Recalibration lancée : ${d.model} (7 jours)`);
      return d;
    }
    case 'sources.set': {
      if (cmd.source !== 'auto') mine(store.devices, cmd.source, 'Appareil');
      profile.sources = { ...DEFAULT_SOURCES, ...(profile.sources ?? {}), [cmd.category]: cmd.source };
      const label = cmd.source === 'auto' ? 'automatique' : store.devices.find((d) => d.id === cmd.source)?.model;
      audit(`Source « ${CATEGORY_LABELS[cmd.category]} » : ${label}`);
      return profile.sources;
    }

    // ── Rééducation ──
    case 'exercise.complete': {
      const ex = must(findExercise(cmd.exerciseId), 'Exercice');
      const c = { id: uid('cmp'), operatorId, exerciseId: ex.id, date: toISODate(now, profile.timeZone), at: now.toISOString(), painAfter: cmd.painAfter };
      store.completions.push(c);
      store.events.push({ id: uid('evt'), operatorId, at: now.toISOString(), kind: 'exercise_done', title: `${ex.name} validé`, detail: `Ressenti : ${cmd.painAfter}/5`, addedBy: author });
      audit(`Exercice validé : ${ex.name} (douleur ${cmd.painAfter}/5)`);
      return c;
    }
    case 'plan.shiftPhase': {
      const plan = mine(store.plans, cmd.planId, 'Plan de retour');
      const i = plan.phases.findIndex((p) => p.id === cmd.phaseId);
      if (i < 0) throw new CommandError(404, 'Phase introuvable');
      const days = clamp(Math.round(cmd.days), -60, 60);
      if (addDays(plan.phases[i].targetDate, days) <= plan.phases[i].startDate) throw new CommandError(400, 'Une phase doit durer au moins un jour');
      // La phase s'allonge ou se raccourcit, les suivantes glissent d'autant
      plan.phases[i].targetDate = addDays(plan.phases[i].targetDate, days);
      for (let k = i + 1; k < plan.phases.length; k++) {
        plan.phases[k].startDate = addDays(plan.phases[k].startDate, days);
        plan.phases[k].targetDate = addDays(plan.phases[k].targetDate, days);
      }
      plan.updatedAt = now.toISOString();
      store.calendar = store.calendar.filter((c) => !(c.operatorId === operatorId && c.id.startsWith(`cal_${plan.id}`)) && !plan.phases.some((p) => c.id === `cal_${p.id}`));
      store.calendar.push(...planCalendarItems(plan, toISODate(now, profile.timeZone)));
      store.events.push({ id: uid('evt'), operatorId, at: now.toISOString(), kind: 'plan_updated', title: `Plan de retour ajusté : « ${plan.phases[i].name} » ${days > 0 ? `+${days}` : days} j`, addedBy: author });
      audit(`Plan de retour ajusté : phase « ${plan.phases[i].name} » ${days > 0 ? 'prolongée' : 'raccourcie'} de ${Math.abs(days)} j`);
      return plan;
    }
    case 'plan.setPhaseExercises': {
      const plan = mine(store.plans, cmd.planId, 'Plan de retour');
      const ph = plan.phases.find((p) => p.id === cmd.phaseId);
      if (!ph) throw new CommandError(404, 'Phase introuvable');
      const valid = [...new Set(cmd.exerciseIds)].filter((id) => !!findExercise(id));
      if (!valid.length) throw new CommandError(400, 'Au moins un exercice valide est requis');
      ph.exerciseIds = valid;
      plan.updatedAt = now.toISOString();
      store.events.push({ id: uid('evt'), operatorId, at: now.toISOString(), kind: 'plan_updated', title: `Exercices ajustés · phase « ${ph.name} »`, addedBy: author });
      audit(`Exercices de la phase « ${ph.name} » mis à jour (${valid.length} exercices)`);
      return plan;
    }

    // ── Récupération, consignes, rendez-vous (Doc et opérateur) ──
    case 'injury.add': {
      const injury: Injury = {
        id: uid('inj'),
        operatorId,
        zone: cmd.zone,
        label: cmd.label.trim() || `Blessure ${ZONE_LABELS[cmd.zone].toLowerCase()}`,
        severity: cmd.severity,
        occurredOn: cmd.occurredOn,
        addedBy: author,
        status: 'active',
      };
      const plan = generateReturnPlan(injury, author, toISODate(now), now);
      injury.returnPlanId = plan.id;
      store.injuries.push(injury);
      store.plans.push(plan);
      store.calendar.push(...planCalendarItems(plan, toISODate(now)));
      store.events.push({ id: uid('evt'), operatorId, at: now.toISOString(), kind: 'injury_added', title: injury.label, detail: `Plan de retour généré : ${plan.phases.map((p) => p.name).join(' → ')}`, addedBy: author });
      audit(`Blessure ajoutée : ${injury.label} (sévérité ${injury.severity}/3), Plan de retour généré`);
      return { injury, plan };
    }
    case 'injury.resolve': {
      const i = mine(store.injuries, cmd.id, 'Blessure');
      i.status = 'resolved';
      store.events.push({ id: uid('evt'), operatorId, at: now.toISOString(), kind: 'injury_resolved', title: `Récupération terminée : ${i.label}`, addedBy: author });
      audit(`Récupération clôturée : ${i.label}`);
      return i;
    }
    case 'event.add': {
      const title = cmd.title.trim().slice(0, 140);
      if (!title) throw new CommandError(400, 'Texte vide');
      store.events.push({ id: uid('evt'), operatorId, at: now.toISOString(), kind: cmd.kind, title, detail: cmd.detail?.slice(0, 600), addedBy: author });
      audit(`${cmd.kind === 'instruction' ? 'Consigne' : 'Note'} ajoutée : ${title}`);
      return null;
    }
    case 'calendar.add': {
      const start = new Date(cmd.start);
      const item: CalendarItem = {
        id: uid('cal'),
        operatorId,
        kind: cmd.kind,
        title: cmd.title.trim() || (cmd.kind === 'checkup' ? 'Check-up' : cmd.kind === 'staff' ? 'Séance staff' : 'Entraînement'),
        start: start.toISOString(),
        end: new Date(start.getTime() + cmd.durationMin * 60_000).toISOString(),
        location: cmd.location,
        addedBy: author,
        synced: true,
        createdAt: now.toISOString(),
      };
      store.calendar.push(item);
      if (cmd.kind !== 'training')
        store.events.push({ id: uid('evt'), operatorId, at: now.toISOString(), kind: 'checkup', title: `${item.title} prévu le ${start.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long' })} à ${fmtTime(item.start)}`, addedBy: author });
      audit(`Rendez-vous ajouté : ${item.title}, ${start.toLocaleDateString('fr-FR')} ${fmtTime(item.start)}`);
      return item;
    }
  }
}

const PERSONAL_LABELS: Record<string, string> = {
  sex: 'sexe',
  birthDate: 'date de naissance',
  heightCm: 'taille',
  weightKg: 'poids',
  bodyFatPct: 'masse grasse',
  activityLevel: 'activité',
  sessionsPerWeek: 'séances/semaine',
  sleepNeedMin: 'besoin de sommeil',
  diet: 'alimentation',
};

function sanitizePersonal(p: PersonalInfo): PersonalInfo {
  return {
    sex: p.sex === 'F' ? 'F' : 'M',
    birthDate: /^\d{4}-\d{2}-\d{2}$/.test(p.birthDate) ? p.birthDate : '1995-01-01',
    heightCm: clamp(Math.round(p.heightCm), 140, 220),
    weightKg: clamp(round(p.weightKg, 1), 40, 180),
    bodyFatPct: p.bodyFatPct === undefined || p.bodyFatPct === null ? undefined : clamp(round(p.bodyFatPct, 1), 4, 50),
    activityLevel: p.activityLevel,
    sessionsPerWeek: clamp(Math.round(p.sessionsPerWeek), 0, 14),
    sleepNeedMin: p.sleepNeedMin === undefined || p.sleepNeedMin === null ? undefined : clamp(Math.round(p.sleepNeedMin), 360, 660),
    diet: p.diet,
  };
}

const DEFAULT_MODELS: Partial<Record<ProviderId, string>> = {
  garmin: 'Garmin Forerunner 965',
  polar: 'Polar Vantage V3',
  oura: 'Oura Ring 4',
  whoop: 'WHOOP 5.0',
  apple_health: 'Apple Watch Series 10',
  suunto: 'Suunto Race',
  health_connect: 'Montre Android (Health Connect)',
};

/** Appairage : nouvel appareil en calibration 7 jours + première synchro simulée (démo) au format natif. */
export function pairDevice(store: DataStore, operatorId: string, provider: ProviderId, author: Author, now: Date, model?: string) {
  const adapter = providers[provider];
  const id = uid('dev');
  const device = {
    id,
    operatorId,
    provider,
    kind: (adapter?.kinds[0] ?? 'watch') as Device['kind'],
    model: model ?? DEFAULT_MODELS[provider] ?? adapter?.label ?? provider,
    pairedAt: now.toISOString(),
    calibrationEndsAt: new Date(now.getTime() + 7 * 86_400_000).toISOString(),
    lastSyncAt: null,
    active: true,
  };
  store.devices.push(device);
  store.events.push({ id: uid('evt'), operatorId, at: now.toISOString(), kind: 'device_paired', title: `${device.model} appairé · calibration de 7 jours lancée`, addedBy: author });
  const h = now.getHours() + now.getMinutes() / 60;
  const day = {
    date: toISODate(now),
    sleep: { bedtime: 23.2, durationMin: 455, deepPct: 0.17, remPct: 0.21, awakeMin: 20 },
    hrv: 64,
    restingHr: 56,
    steps: Math.round(9000 * clamp((h - 6) / 16, 0.05, 1)),
    activeKcal: 380,
    stress: 30,
    energyHigh: 78,
    energyLow: 40,
    ambientTempC: 22,
    activities: [],
  };
  const r = rng(hashString(operatorId + provider));
  const payload =
    provider === 'garmin' ? mockGarminPayloads(day, r, operatorId)
    : provider === 'polar' ? mockPolarPayloads(day, r, operatorId)
    : provider === 'oura' ? mockOuraPayloads(day, r, operatorId)
    : provider === 'whoop' ? mockWhoopPayloads(day, r, operatorId)
    : provider === 'apple_health' ? mockAppleHealthFirst(day, r, operatorId)
    : null;
  if (payload) ingest(store, id, 'first_sync', payload, now);
  return device;
}

const fmtTime = (iso: string) => new Date(iso).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });

/** Charge d'une séance saisie : méthode sRPE (durée × effort), ramenée à l'échelle TRIMP. */
export const sessionLoad = (durationMin: number, rpe: number) => round((durationMin * rpe) / 4);

function mealLabelFor(d: Date) {
  const h = d.getHours();
  return h < 10.5 ? 'Petit-déj' : h < 15 ? 'Déjeuner' : h < 18.5 ? 'Collation' : 'Dîner';
}

function toMealItem(i: MealItemInput): MealItem {
  return {
    id: i.id ?? uid('item'),
    name: i.name.trim().slice(0, 60) || 'Aliment',
    emoji: i.emoji ?? '🍽️',
    portion: 1,
    grams: Math.max(0, Math.round(i.grams)),
    base: { proteinG: round(i.proteinG, 1), carbsG: round(i.carbsG, 1), fatG: round(i.fatG, 1), kcal: Math.round(i.kcal) },
    glycemicIndex: clamp(Math.round(i.glycemicIndex ?? 50), 0, 100),
    confidence: 1,
    removed: i.removed,
  };
}

/** Recale une nuit sur de nouveaux horaires : phases et segments mis à l'échelle. */
function rescaleSleep(s: SleepSession, start: Date, end: Date) {
  const o0 = new Date(s.start).getTime();
  const o1 = new Date(s.end).getTime();
  const n0 = start.getTime();
  const n1 = end.getTime();
  const k = (n1 - n0) / Math.max(1, o1 - o0);
  const map = (iso: string) => new Date(n0 + (new Date(iso).getTime() - o0) * k).toISOString();
  s.segments = s.segments.map((g) => ({ ...g, start: map(g.start), end: map(g.end) }));
  if (s.stagesUnknown) s.totals = { light: Math.round((n1 - n0) / 60_000), deep: 0, rem: 0, awake: 0 };
  else s.totals = { deep: Math.round(s.totals.deep * k), light: Math.round(s.totals.light * k), rem: Math.round(s.totals.rem * k), awake: Math.round(s.totals.awake * k) };
  s.start = start.toISOString();
  s.end = end.toISOString();
  s.date = toISODate(end);
}

/** Item d'un repas tel qu'affiché/édité côté client (grammes + macros pour ces grammes). */
export function mealItemView(i: MealItem): MealItemInput {
  return {
    id: i.id,
    name: i.name,
    emoji: i.emoji,
    grams: Math.round((i.grams ?? 100) * i.portion),
    proteinG: round(i.base.proteinG * i.portion, 1),
    carbsG: round(i.base.carbsG * i.portion, 1),
    fatG: round(i.base.fatG * i.portion, 1),
    kcal: Math.round(i.base.kcal * i.portion),
    glycemicIndex: i.glycemicIndex,
    removed: i.removed,
  };
}

/** Met un aliment à l'échelle d'une nouvelle quantité (macros proportionnelles aux grammes). */
export function scaleItem(i: MealItemInput, grams: number): MealItemInput {
  const k = i.grams > 0 ? grams / i.grams : 1;
  return { ...i, grams, proteinG: round(i.proteinG * k, 1), carbsG: round(i.carbsG * k, 1), fatG: round(i.fatG * k, 1), kcal: Math.round(i.kcal * k) };
}

// ───────────────────────── Lectures ─────────────────────────

export function getScoreDetail(store: DataStore, operatorId: string, key: ScoreKey, now = new Date(), days = 30, date?: ISODate, allowedScope?: ConsentScope[]) {
  if (!scopeAllowsScore(allowedScope, key)) throw new CommandError(403, `Catégorie non partagée (${SCORE_META[key].label})`);
  const ctx = buildContext(store, operatorId, now);
  const hist = scoreHistory(ctx, date ?? ctx.today, days);
  const today = hist.at(-1)!.scores[key];
  return {
    key,
    meta: SCORE_META[key],
    today,
    history: hist.map((h) => ({ date: h.date, value: h.scores[key].value, confidence: h.scores[key].confidence.level })),
  };
}

export type HistoryKind = 'forme' | 'sommeil' | 'douleur' | 'nutrition';

/** Historique modifiable de chaque onglet (14 jours par défaut, du plus récent au plus ancien). */
export function getHistory(store: DataStore, operatorId: string, kind: HistoryKind, now = new Date(), days = 14, allowedScope?: ConsentScope[]) {
  if (!scopeAllowsScore(allowedScope, kind)) throw new CommandError(403, `Catégorie non partagée (${SCORE_META[kind].label})`);
  const profile = store.profiles.find((p) => p.userId === operatorId);
  const tz = profile?.timeZone;
  const today = toISODate(now, tz);
  const from = addDays(today, -(days - 1));
  const inRange = (d: string) => d >= from && d <= today;
  const byDesc = (a: { at?: string; start?: string }, b: { at?: string; start?: string }) => (b.at ?? b.start ?? '').localeCompare(a.at ?? a.start ?? '');
  const dates = Array.from({ length: days }, (_, i) => addDays(today, -i));
  switch (kind) {
    case 'forme': {
      const ctx = buildContext(store, operatorId, now);
      const devName = (id?: string) => (id && id !== 'manual' ? store.devices.find((d) => d.id === id)?.model ?? id : 'Saisie');
      return {
        kind,
        days: dates.map((date) => {
          const d = ctx.dailies.get(date);
          const used = ctx.resolution.days.get(date)?.used.activity;
          return {
            date,
            steps: d?.steps ?? null,
            stepsEdited: used === 'manual',
            stepsOrigin: d?.origin ?? null,
            stepsSource: d?.steps !== undefined ? devName(used) : null,
            activities: (ctx.activities.get(date) ?? []).slice().sort(byDesc).map((a) => ({ ...a, mergedFrom: ctx.resolution.merged.get(a.id)?.length ?? 0 })),
          };
        }),
      };
    }
    case 'sommeil': {
      const ctx = buildContext(store, operatorId, now);
      const devName = (id?: string) => (id && id !== 'manual' ? store.devices.find((d) => d.id === id)?.model ?? id : 'Saisie');
      const sessions = [...ctx.sleeps.values(), ...ctx.naps.values()]
        .filter((x) => inRange(x.date) && x.totals.deep + x.totals.light + x.totals.rem > 0)
        .map((x) => {
          const r = ctx.resolution.days.get(x.date);
          return { ...x, sourceLabel: devName(x.nap ? x.deviceId : r?.used.sleep), heartSourceLabel: x.nap ? null : r?.used.heart && r.used.heart !== r.used.sleep ? devName(r.used.heart) : null, otherSources: x.nap ? 0 : Math.max(0, (r?.candidates.sleep ?? 1) - 1) };
        })
        .sort(byDesc);
      return { kind, sessions };
    }
    case 'douleur':
      return {
        kind,
        entries: store.checkins.filter((c) => c.operatorId === operatorId && inRange(c.date) && (c.pains.length > 0 || c.noPain || c.context === 'pain_entry')).sort(byDesc),
        injuries: !allowedScope || allowedScope.includes('injuries') ? store.injuries.filter((i) => i.operatorId === operatorId) : [],
        activities: Object.fromEntries(store.activities.filter((a) => a.operatorId === operatorId && inRange(a.date)).map((a) => [a.id, a.label])),
      };
    case 'nutrition':
      return {
        kind,
        days: dates.map((date) => ({
          date,
          meals: store.meals.filter((m) => m.operatorId === operatorId && m.date === date).sort(byDesc),
          drinks: store.hydration.filter((h) => h.operatorId === operatorId && toISODate(new Date(h.at), tz) === date).sort(byDesc),
        })),
      };
  }
}

/** Journal des actions : celles d'un acteur (« Mes actions ») ou celles qui concernent un opérateur. */
export function getAudit(store: DataStore, filter: { actorId?: string; operatorId?: string }, limit = 100) {
  return store.audit
    .filter((a) => (!filter.actorId || a.actorId === filter.actorId) && (!filter.operatorId || a.operatorId === filter.operatorId))
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, limit)
    .map((a) => ({ ...a, actorName: actorName(store, a.actorId), operatorName: actorName(store, a.operatorId) }));
}

export const actorName = (store: DataStore, id: string) => {
  const u = store.users.find((x) => x.id === id);
  if (!u) return id;
  return u.role === 'doc' ? `Dr ${u.lastName}` : `${u.firstName} ${u.lastName}`;
};

export const ZONE_LABELS: Record<BodyZone, string> = {
  head: 'Tête',
  neck: 'Nuque',
  shoulder_l: 'Épaule gauche',
  shoulder_r: 'Épaule droite',
  chest: 'Poitrine',
  upper_back: 'Haut du dos',
  lower_back: 'Bas du dos',
  elbow_l: 'Coude gauche',
  elbow_r: 'Coude droit',
  wrist_l: 'Poignet gauche',
  wrist_r: 'Poignet droit',
  hip_l: 'Hanche gauche',
  hip_r: 'Hanche droite',
  thigh_l: 'Cuisse gauche',
  thigh_r: 'Cuisse droite',
  knee_l: 'Genou gauche',
  knee_r: 'Genou droit',
  calf_l: 'Mollet gauche',
  calf_r: 'Mollet droit',
  ankle_l: 'Cheville gauche',
  ankle_r: 'Cheville droite',
};

export const ACTIVITY_LABELS: Record<Activity['type'], string> = {
  run: 'Course',
  strength: 'Renforcement',
  bike: 'Vélo',
  swim: 'Natation',
  hike: 'Marche',
  mobility: 'Mobilité',
  combat: 'Combat',
  other: 'Autre',
};

export { atTime };

// ───────────────────────── Profil & Récupération ─────────────────────────

/** Mon compte : informations personnelles, objectif, cibles calculées et leur détail. */
export function getProfileView(store: DataStore, operatorId: string, now = new Date()) {
  const ctx = buildContext(store, operatorId, now);
  const user = store.users.find((u) => u.id === operatorId)!;
  const consent = store.consents.find((c) => c.operatorId === operatorId && !c.revokedAt) ?? null;
  const weights = (store.weights ?? [])
    .filter((w) => w.operatorId === operatorId)
    .sort((a, b) => a.date.localeCompare(b.date) || a.at.localeCompare(b.at));
  return {
    user: { id: user.id, firstName: user.firstName, lastName: user.lastName, callsign: user.callsign },
    profile: ctx.profile,
    plan: ctx.plan,
    consent,
    devices: store.devices.filter((d) => d.operatorId === operatorId),
    weights,
  };
}

/** Récupération : blessures, Plan de retour (statuts du jour), exercices et validations. */
export function getRecovery(store: DataStore, operatorId: string, now = new Date()) {
  const ctx = buildContext(store, operatorId, now);
  const today = ctx.today;
  const plans = ctx.plans.map((p) => ({
    ...p,
    injury: store.injuries.find((i) => i.id === p.injuryId)!,
    phases: p.phases.map((ph) => ({ ...ph, exercises: ph.exerciseIds.map((id) => findExercise(id)!).filter(Boolean) })),
  }));
  return {
    injuries: ctx.injuries,
    plans,
    completionsToday: ctx.completions.filter((c) => c.date === today),
    completions14: ctx.completions.filter((c) => c.date >= addDays(today, -13)).sort((a, b) => b.at.localeCompare(a.at)),
    /** Changements récents de la Récupération (blessure ajoutée, plan ajusté…), pour les nouveautés. */
    recentChanges: store.events
      .filter((e) => e.operatorId === operatorId && ['injury_added', 'injury_resolved', 'plan_updated'].includes(e.kind))
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, 6),
  };
}

// ───────────────────────── Référentiel capteurs (organisation) ─────────────────────────

export type OrgCommand =
  | { type: 'norm.setReference'; model: string }
  | { type: 'norm.setFactor'; model: string; metric: NormMetric; factor: Factor | null }
  | { type: 'norm.resetModel'; model: string }
  | { type: 'norm.learn' };

/** Écritures au niveau de l'organisation (référentiel) : réservées au staff santé. */
export function dispatchOrg(store: DataStore, actor: Actor, cmd: OrgCommand, now = new Date()): unknown {
  if (actor.role !== 'doc') throw new CommandError(403, 'Réservé au staff santé');
  const cfg = store.normalization;
  const audit = (summary: string) => store.audit.push({ id: uid('aud'), operatorId: 'org', actorId: actor.userId, actorRole: actor.role, action: cmd.type, summary, at: now.toISOString() });
  switch (cmd.type) {
    case 'norm.setReference': {
      if (!store.devices.some((d) => d.model === cmd.model)) throw new CommandError(404, 'Modèle inconnu');
      cfg.referenceModel = cmd.model;
      cfg.models = cfg.models.filter((m) => m.model !== cmd.model && m.source === 'manual');
      cfg.models.push(...learnModels(store, now));
      store.calibrations = [];
      audit(`Modèle de référence : ${cmd.model} (facteurs appris recalculés)`);
      return cfg;
    }
    case 'norm.setFactor': {
      let m = cfg.models.find((x) => x.model === cmd.model);
      const device = store.devices.find((d) => d.model === cmd.model);
      if (!device) throw new CommandError(404, 'Modèle inconnu');
      if (!m) {
        m = { model: cmd.model, provider: device.provider, factors: {}, source: 'manual' };
        cfg.models.push(m);
      }
      if (cmd.factor) m.factors[cmd.metric] = { scale: round(clamp(cmd.factor.scale, 0.3, 3), 3), offset: round(clamp(cmd.factor.offset, -50, 50), 1) };
      else delete m.factors[cmd.metric];
      m.source = 'manual';
      m.updatedAt = now.toISOString();
      const label = NORM_METRICS.find((x) => x.id === cmd.metric)?.label ?? cmd.metric;
      audit(`Référentiel · ${cmd.model} · ${label} : ${cmd.factor ? fmtFactor(cmd.factor, NORM_METRICS.find((x) => x.id === cmd.metric)!.kind) : 'aucune correction'}`);
      return m;
    }
    case 'norm.resetModel': {
      cfg.models = cfg.models.filter((m) => m.model !== cmd.model);
      cfg.models.push(...learnModels(store, now).filter((m) => m.model === cmd.model));
      audit(`Référentiel · ${cmd.model} : retour aux facteurs appris`);
      return cfg;
    }
    case 'norm.learn': {
      const manual = cfg.models.filter((m) => m.source === 'manual');
      cfg.models = [...manual, ...learnModels(store, now)];
      audit(`Référentiel recalculé sur la cohorte (${cfg.models.filter((m) => m.source === 'learned').length} modèles appris)`);
      return cfg;
    }
  }
}

/** Vue du référentiel : modèle de référence, tous les modèles présents, facteurs et leur origine. */
export function getNormalizationView(store: DataStore) {
  const cfg = store.normalization;
  const models = [...new Set(store.devices.filter((d) => d.kind !== 'cgm').map((d) => d.model))].map((model) => {
    const devices = store.devices.filter((d) => d.model === model);
    const entry = cfg.models.find((m) => m.model === model);
    return {
      model,
      provider: devices[0].provider,
      kind: devices[0].kind,
      operators: new Set(devices.map((d) => d.operatorId)).size,
      isReference: model === cfg.referenceModel,
      entry: entry ?? null,
      brandDefaults: PROVIDER_DEFAULTS[devices[0].provider] ?? {},
    };
  });
  return { referenceModel: cfg.referenceModel, models, metrics: NORM_METRICS };
}

/** Mes appareils : état, calibration, facteurs appliqués et rôle de chacun dans l'arbitrage. */
export function getDevicesView(store: DataStore, operatorId: string, now = new Date()) {
  const ctx = buildContext(store, operatorId, now);
  const lastDay = [...ctx.resolution.days.keys()].sort().at(-1);
  const used = lastDay ? ctx.resolution.days.get(lastDay)!.used : {};
  return {
    referenceModel: store.normalization.referenceModel,
    sources: { ...DEFAULT_SOURCES, ...(ctx.profile.sources ?? {}) },
    used,
    devices: store.devices
      .filter((d) => d.operatorId === operatorId && d.kind !== 'cgm')
      .map((d) => {
        const f = factorsFor(store, d);
        const personal = store.calibrations.find((c) => c.deviceId === d.id);
        return {
          ...d,
          calibration: calibrationStatus(d, now),
          isReference: f.isReference,
          factors: Object.entries(f.factors).map(([metric, factor]) => ({ metric: metric as NormMetric, label: NORM_METRICS.find((m) => m.id === metric)?.label ?? metric, kind: NORM_METRICS.find((m) => m.id === metric)?.kind ?? 'ratio', factor: factor as Factor, origin: f.origin[metric as NormMetric] })),
          personal: personal ? { method: personal.method, pairs: personal.pairs, learnedAt: personal.learnedAt } : null,
          roles: (Object.entries(used) as Array<[SourceCategory, string]>).filter(([, id]) => id === d.id).map(([c]) => CATEGORY_LABELS[c]),
        };
      }),
  };
}
