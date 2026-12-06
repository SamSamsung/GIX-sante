/** Assemble tout ce dont le tableau de bord rouge a besoin, pour un opérateur et une date. */
import { calibrationStatus, type CalibrationStatus } from './calibration';
import { buildContext, type OpContext } from './context';
import { estimateHydration, type HydrationEstimate } from './hydration';
import { estimatedGlycemicCurve, glucoseSmoothness, mealTotals, type GlycemicLevel } from './nutrition';
import { dayFraction, SCORE_KEYS, scoresForDate, trend, type TrendDir } from './scoring';
import type { DataStore } from './store';
import type {
  CalendarItem,
  DataOrigin,
  DrinkPreset,
  ISODate,
  Macros,
  Meal,
  ScoreKey,
  ScoreResult,
  SleepSegment,
  SleepSession,
  TimelineEvent,
  WidgetPref,
} from './types';
import { addDays, hoursSince, localHour, round } from './util';
import { computeReminders, type Reminder } from './reminders';
import { GOALS } from './goals';

export interface ScoreCard extends ScoreResult {
  trend: { dir: TrendDir; delta: number | null };
  spark: Array<number | null>; // 7 derniers jours
}

export interface Badge {
  id: string;
  label: string;
  icon: string;
  earnedAt?: ISODate;
  progress?: number; // 0-1 pour les badges en cours
}

export interface DashboardDTO {
  operator: { id: string; firstName: string; callsign?: string };
  date: ISODate;
  generatedAt: string;
  layout: WidgetPref[];
  streak: { days: number; best: number; todayCounted: boolean };
  badges: Badge[];
  sync: { lastWatchSync: string | null; hoursSince: number; stale: boolean; devices: Array<{ id: string; model: string; kind: string; lastSyncAt: string | null; calibration: CalibrationStatus | null }> };
  calibration: CalibrationStatus | null;
  scores: Record<ScoreKey, ScoreCard>;
  checkin: { doneToday: boolean; lastAt: string | null };
  /** Séance terminée sans ressenti noté : la carte « Comment tu te sens ? » s'affiche. */
  pendingSession: { activityId: string; label: string; type: string; endedAt: string; durationMin: number } | null;
  drinks: DrinkPreset[];
  reminders: Reminder[];
  goal: { type: string; label: string };
  glucose:
    | { mode: 'cgm'; unit: 'g/L'; target: [number, number]; points: Array<{ t: string; v: number }>; meals: MealPin[]; last?: number; timeInRange?: number }
    | { mode: 'estimated'; points: Array<{ t: string; v: number; level: GlycemicLevel; forecast?: boolean }>; meals: MealPin[]; peakLevel: GlycemicLevel | null; peakAt?: string; peakValue?: number; peakForecast?: boolean; smoothness: 'smooth' | 'waves' | 'spiky'; zones: { low: number; high: number } };
  sleep: null | { session: SleepSession; segments: SleepSegment[]; asleepMin: number; score: number | null; origin: DataOrigin; provisional: boolean };
  intake: {
    totals: Macros;
    targets: Macros;
    proteinPct: number | null;
    dayFraction: number;
    meals: Meal[];
    hydration: HydrationEstimate;
  };
  events: Array<TimelineEvent & { by: 'doc' | 'me' | 'system' }>;
  calendar: CalendarItem[];
}

export interface MealPin {
  id: string;
  at: string;
  label: string;
  emoji: string;
  hue: number;
  kcal: number;
}


/** Un jour « actif » = n'importe quel signal (sync montre, check-in, repas, gourde, exercice). Jamais un reproche. */
function activeDay(ctx: OpContext, d: ISODate) {
  return (
    ctx.sleeps.has(d) ||
    ctx.dailies.has(d) ||
    ctx.checkins.some((c) => c.date === d) ||
    (ctx.meals.get(d)?.length ?? 0) > 0 ||
    (ctx.hydration.get(d)?.length ?? 0) > 0 ||
    ctx.completions.some((c) => c.date === d)
  );
}

export function computeStreak(ctx: OpContext, date: ISODate) {
  const todayCounted = activeDay(ctx, date);
  let days = 0;
  // la journée en cours ne casse jamais la série
  for (let d = todayCounted ? date : addDays(date, -1); activeDay(ctx, d); d = addDays(d, -1)) {
    days++;
    if (days > 400) break;
  }
  let best = 0;
  let run = 0;
  for (let i = 60; i >= 0; i--) {
    run = activeDay(ctx, addDays(date, -i)) ? run + 1 : 0;
    best = Math.max(best, run);
  }
  // l'historique de démo ne couvre que 30 jours ; on reprend l'ancienneté déclarée au profil
  return { days, best: Math.max(best, days), todayCounted };
}

function computeBadges(ctx: OpContext, date: ISODate, streak: number): Badge[] {
  const badges: Badge[] = [];
  const milestones = [7, 21, 50, 100];
  for (const m of milestones) {
    if (streak >= m) badges.push({ id: `streak_${m}`, label: `Série ${m} j`, icon: 'flame', earnedAt: date });
  }
  const next = milestones.find((m) => streak < m);
  if (next) badges.push({ id: `streak_${next}`, label: `Série ${next} j`, icon: 'flame', progress: round(streak / next, 2) });
  // Protéines atteintes 5 jours sur 7
  let proteinDays = 0;
  for (let i = 1; i <= 7; i++) {
    const t = mealTotals(ctx.meals.get(addDays(date, -i)) ?? []);
    if (t.proteinG >= ctx.targets.proteinG * 0.9) proteinDays++;
  }
  badges.push(proteinDays >= 5 ? { id: 'protein_week', label: 'Semaine protéinée', icon: 'beef', earnedAt: date } : { id: 'protein_week', label: 'Semaine protéinée', icon: 'beef', progress: round(proteinDays / 5, 2) });
  // Nuits ≥ 7 h 30 sur 7 jours
  let goodNights = 0;
  for (let i = 0; i < 7; i++) {
    const s = ctx.sleeps.get(addDays(date, -i));
    if (s && s.totals.deep + s.totals.light + s.totals.rem >= 450) goodNights++;
  }
  badges.push(goodNights >= 5 ? { id: 'sleep_week', label: 'Maître du sommeil', icon: 'moon', earnedAt: date } : { id: 'sleep_week', label: 'Maître du sommeil', icon: 'moon', progress: round(goodNights / 5, 2) });
  return badges;
}

const mealPins = (meals: Meal[]): MealPin[] =>
  meals.map((m) => ({
    id: m.id,
    at: m.at,
    label: m.label,
    emoji: 'emoji' in m.photo ? m.photo.emoji : '🍽️',
    hue: 'hue' in m.photo ? m.photo.hue : 0,
    kcal: mealTotals([m]).kcal,
  }));

export function buildDashboard(store: DataStore, operatorId: string, now = new Date(), date?: ISODate): DashboardDTO {
  const ctx = buildContext(store, operatorId, now);
  const day = date ?? ctx.today;
  const user = store.users.find((u) => u.id === operatorId)!;

  // Scores du jour + 7 jours précédents pour la tendance
  const prev: Array<Record<ScoreKey, ScoreResult>> = [];
  for (let i = 7; i >= 1; i--) prev.push(scoresForDate(ctx, addDays(day, -i)));
  const cur = scoresForDate(ctx, day);
  const scores = Object.fromEntries(
    SCORE_KEYS.map((k) => [
      k,
      { ...cur[k], trend: trend(cur[k].value, prev.map((p) => p[k].value)), spark: [...prev.map((p) => p[k].value), cur[k].value] },
    ]),
  ) as Record<ScoreKey, ScoreCard>;

  const devices = store.devices.filter((d) => d.operatorId === operatorId && d.active);
  const watch = devices.filter((d) => d.kind !== 'cgm').sort((a, b) => b.pairedAt.localeCompare(a.pairedAt)).find((d) => calibrationStatus(d, now)?.inProgress) ?? devices.find((d) => d.kind === 'watch');
  const h = hoursSince(ctx.lastWatchSync, now);
  const streak = computeStreak(ctx, day);

  // Glycémie
  const meals = ctx.meals.get(day) ?? [];
  const trace = ctx.glucose.get(day);
  let glucose: DashboardDTO['glucose'];
  if (ctx.hasCgm && trace) {
    const pts = trace.samples.map((s) => ({ t: s.t, v: s.gL }));
    const inRange = pts.filter((p) => p.v >= 0.7 && p.v <= 1.1).length;
    glucose = { mode: 'cgm', unit: 'g/L', target: [0.7, 1.1], points: pts, meals: mealPins(meals), last: pts.at(-1)?.v, timeInRange: pts.length ? Math.round((100 * inRange) / pts.length) : undefined };
  } else {
    const nowH = day === ctx.today ? localHour(now, ctx.profile.timeZone) : 24;
    const pts = estimatedGlycemicCurve(day, meals, nowH);
    const peak = pts.reduce<'low' | 'moderate' | 'high' | null>((a, p) => (p.level === 'high' || a === 'high' ? 'high' : p.level === 'moderate' || a === 'moderate' ? 'moderate' : 'low'), null);
    const top = pts.reduce<(typeof pts)[number] | undefined>((a, p) => (!a || p.v > a.v ? p : a), undefined);
    glucose = { mode: 'estimated', points: pts, meals: mealPins(meals), peakLevel: meals.length ? peak : null, peakAt: meals.length ? top?.t : undefined, peakValue: meals.length ? top?.v : undefined, peakForecast: meals.length ? !!top?.forecast : undefined, smoothness: glucoseSmoothness(pts.map((p) => p.v)), zones: { low: 0.7, high: 1.4 } };
  }

  // Sommeil (ignorer un support VFC seul de durée nulle)
  const sess = ctx.sleeps.get(day);
  const asleepMin = sess ? sess.totals.deep + sess.totals.light + sess.totals.rem : 0;
  const sleep =
    sess && asleepMin > 0
      ? {
          session: sess,
          segments: sess.segments,
          asleepMin,
          score: cur.sommeil.value,
          origin: sess.origin,
          provisional: cur.sommeil.provisional,
        }
      : null;

  // Apports
  const t = ctx.targets;
  const totals = mealTotals(meals);
  const hydration = estimateHydration(ctx, day);

  // Journal
  const events = store.events
    .filter((e) => e.operatorId === operatorId)
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, 12)
    .map((e) => ({ ...e, by: (e.addedBy.role === 'doc' ? 'doc' : e.addedBy.role === 'operator' ? 'me' : 'system') as 'doc' | 'me' | 'system' }));

  // Calendrier : -7 j → +35 j
  const from = addDays(day, -7);
  const to = addDays(day, 35);
  const calendar = store.calendar
    .filter((c) => c.operatorId === operatorId && c.start.slice(0, 10) >= from && c.start.slice(0, 10) <= to)
    .sort((a, b) => a.start.localeCompare(b.start));

  // Check-in après séance : dernière séance terminée depuis moins de 12 h, sans ressenti noté
  const doneFor = new Set(ctx.checkins.map((c) => c.activityId).filter(Boolean));
  const ended = [...(ctx.activities.get(day) ?? []), ...(ctx.activities.get(addDays(day, -1)) ?? [])]
    .map((a) => ({ a, end: new Date(new Date(a.start).getTime() + a.durationMin * 60_000) }))
    .filter(({ a, end }) => end.getTime() <= now.getTime() && now.getTime() - end.getTime() < 12 * 3_600_000 && !doneFor.has(a.id))
    .sort((x, y) => y.end.getTime() - x.end.getTime());
  const pendingSession = ended[0]
    ? { activityId: ended[0].a.id, label: ended[0].a.label, type: ended[0].a.type, endedAt: ended[0].end.toISOString(), durationMin: ended[0].a.durationMin }
    : null;

  const lastCheckin = ctx.checkins[0];
  return {
    operator: { id: operatorId, firstName: user.firstName, callsign: user.callsign },
    date: day,
    generatedAt: now.toISOString(),
    layout: ctx.profile.layout,
    streak,
    badges: computeBadges(ctx, day, streak.days),
    sync: {
      lastWatchSync: ctx.lastWatchSync,
      hoursSince: Number.isFinite(h) ? round(h, 1) : -1,
      stale: Number.isFinite(h) && h > 30,
      devices: devices.map((d) => ({ id: d.id, model: d.model, kind: d.kind, lastSyncAt: d.lastSyncAt, calibration: calibrationStatus(d, now) })),
    },
    calibration: calibrationStatus(watch, now),
    scores,
    checkin: { doneToday: lastCheckin?.date === day, lastAt: lastCheckin?.at ?? null },
    pendingSession,
    drinks: ctx.profile.drinks,
    reminders: computeReminders(store, operatorId, now, ctx),
    goal: { type: ctx.profile.goal.type, label: GOALS[ctx.profile.goal.type].label },
    glucose,
    sleep,
    intake: {
      totals,
      targets: { proteinG: t.proteinG, carbsG: t.carbsG, fatG: t.fatG, kcal: t.kcal },
      proteinPct: meals.length ? Math.round((100 * totals.proteinG) / t.proteinG) : null,
      dayFraction: dayFraction(ctx, day),
      meals,
      hydration,
    },
    events,
    calendar,
  };
}
