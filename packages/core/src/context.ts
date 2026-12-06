import type { DataStore } from './store';
import type {
  Activity,
  CheckIn,
  DailyMetrics,
  ExerciseCompletion,
  GlucoseTrace,
  HydrationLog,
  Injury,
  ISODate,
  Meal,
  OperatorProfile,
  ReturnPlan,
  SleepSession,
} from './types';
import { ageOn, computeTargets, type TargetsPlan } from './goals';
import type { ReturnPhase, Targets } from './types';
import { ensureCalibrations } from './normalization';
import { trimp } from './scoring/common';
import { resolveSources, type Resolution } from './sources';
import { mean, toISODate } from './util';

/** Vue indexée des données d'un opérateur, construite une fois par requête. */
export interface OpContext {
  store: DataStore;
  operatorId: string;
  profile: OperatorProfile;
  now: Date;
  today: ISODate;
  sleeps: Map<ISODate, SleepSession>;
  naps: Map<ISODate, SleepSession>;
  dailies: Map<ISODate, DailyMetrics>;
  activities: Map<ISODate, Activity[]>;
  meals: Map<ISODate, Meal[]>;
  hydration: Map<ISODate, HydrationLog[]>;
  glucose: Map<ISODate, GlucoseTrace>;
  checkins: CheckIn[]; // triés du plus récent au plus ancien
  completions: ExerciseCompletion[];
  injuries: Injury[];
  plans: ReturnPlan[];
  lastWatchSync: string | null;
  hasCgm: boolean;
  /** Cibles du jour calculées depuis le profil, l'objectif et l'entraînement réel. */
  targets: Targets;
  plan: TargetsPlan;
  /** Arbitrage multi-capteurs (source retenue par catégorie et par jour, doublons fusionnés). */
  resolution: Resolution;
}

/** Statut d'une phase du Plan de retour, recalculé chaque jour (les dates peuvent être modifiées par le Doc). */
export const phaseStatus = (p: ReturnPhase, today: string): ReturnPhase['status'] => (p.targetDate <= today ? 'done' : p.startDate <= today ? 'current' : 'upcoming');

const group = <T>(xs: T[], key: (x: T) => string) => {
  const m = new Map<string, T[]>();
  for (const x of xs) {
    const k = key(x);
    const arr = m.get(k);
    if (arr) arr.push(x);
    else m.set(k, [x]);
  }
  return m;
};

export function buildContext(store: DataStore, operatorId: string, now = new Date()): OpContext {
  const profile = store.profiles.find((p) => p.userId === operatorId);
  if (!profile) throw new Error(`Profil introuvable : ${operatorId}`);
  const tz = profile.timeZone;
  const mine = <T extends { operatorId: string }>(xs: T[]) => xs.filter((x) => x.operatorId === operatorId);
  const devices = mine(store.devices);
  // Dernière synchro, tous capteurs portés confondus (montre, bague, bracelet, téléphone)
  const watchSyncs = devices.filter((d) => d.kind !== 'cgm' && d.lastSyncAt).map((d) => d.lastSyncAt!);
  ensureCalibrations(store, operatorId, now);
  const resolution = resolveSources(store, operatorId);
  const days = [...resolution.days.entries()];
  const today = toISODate(now, tz);
  const plans = mine(store.plans);
  for (const pl of plans) for (const ph of pl.phases) ph.status = phaseStatus(ph, today);

  // TRIMP personnalisé (sexe, FC max estimée selon l'âge / observée, FC repos moyenne de l'opérateur)
  const rhrSamples = days.map(([, r]) => r.sleep?.restingHr ?? r.daily?.restingHr).filter((v): v is number => typeof v === 'number' && v >= 35 && v <= 100);
  const hrRest = rhrSamples.length >= 3 ? mean(rhrSamples) : 55;
  const age = ageOn(profile.personal.birthDate, today);
  const observedMaxHr = resolution.activities.reduce((m, a) => Math.max(m, a.stats?.maxHr ?? 0), 0);
  const hrMax = Math.max(Math.round(208 - 0.7 * age), observedMaxHr);
  const activities = resolution.activities.map((a) =>
    a.origin === 'auto' && !a.edited && a.avgHr !== undefined
      ? { ...a, load: trimp(a.durationMin, a.avgHr, { hrRest, hrMax, sex: profile.personal.sex }) }
      : a,
  );

  const plan = computeTargets(profile.personal, profile.goal, activities, today);
  return {
    store,
    operatorId,
    profile,
    now,
    today,
    sleeps: new Map(days.filter(([, r]) => r.sleep).map(([d, r]) => [d, r.sleep!])),
    naps: new Map(days.filter(([, r]) => r.nap).map(([d, r]) => [d, r.nap!])),
    dailies: new Map(days.filter(([, r]) => r.daily).map(([d, r]) => [d, r.daily!])),
    activities: group(activities, (a) => a.date),
    meals: group(
      mine(store.meals).sort((a, b) => a.at.localeCompare(b.at)),
      (m) => m.date,
    ),
    hydration: group(mine(store.hydration), (h) => toISODate(new Date(h.at), tz)),
    glucose: new Map(mine(store.glucose).map((g) => [g.date, g])),
    checkins: mine(store.checkins).sort((a, b) => b.at.localeCompare(a.at)),
    completions: mine(store.completions),
    injuries: mine(store.injuries),
    plans,
    targets: plan.targets,
    plan,
    resolution,
    lastWatchSync: watchSyncs.sort().at(-1) ?? null,
    hasCgm: devices.some((d) => d.kind === 'cgm' && d.active),
  };
}
