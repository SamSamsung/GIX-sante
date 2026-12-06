/**
 * Les 5 scores (0-100, 100 = meilleur niveau, y compris « Douleur » où 100 = aucune douleur).
 * Chaque score est la moyenne pondérée de composantes disponibles ; voir docs/04-modele-donnees-scores.md.
 */
import { calibrationStatus } from '../calibration';
import type { OpContext } from '../context';
import { estimateHydration } from '../hydration';
import { mealTotals } from '../nutrition';
import { KCAL_WINDOW } from '../goals';
import type { ISODate, ScoreKey, ScoreResult } from '../types';
import { addDays, clamp, daysBetween, hoursSince, localHour, mean, round, sd } from '../util';
import { aggregate, freshnessFactor, type Component } from './common';

export * from './common';

export const SCORE_KEYS: ScoreKey[] = ['sante', 'forme', 'sommeil', 'douleur', 'nutrition'];

export const SCORE_META: Record<ScoreKey, { label: string; short: string; explain: string }> = {
  sante: {
    label: 'Santé',
    short: 'SAN',
    explain:
      "Ton état général du jour. On combine ton niveau de stress mesuré par la montre, ton humeur du check-in, et tes scores Sommeil, Douleur et Nutrition. Si tu suis un Plan de retour, ta régularité sur les exercices compte aussi.",
  },
  forme: {
    label: 'Forme',
    short: 'FOR',
    explain:
      "Ta capacité à encaisser de l'intensité aujourd'hui. On compare ta variabilité cardiaque (VFC) et ta fréquence au repos de la nuit à ta propre ligne de base, on regarde ton énergie au réveil, l'équilibre entre ta charge des 7 derniers jours et celle des 4 dernières semaines, tes pas d'hier et tes séances par rapport à ton objectif.",
  },
  sommeil: {
    label: 'Sommeil',
    short: 'SOM',
    explain:
      "La qualité de ta nuit : assez d'heures par rapport à ton besoin, assez de sommeil profond et paradoxal, peu de réveils, et des horaires réguliers. Ton ressenti au réveil affine le score si tu le donnes.",
  },
  douleur: {
    label: 'Douleur',
    short: 'DOU',
    explain:
      "100 = aucune douleur. On part de tes zones signalées au check-in (la plus forte compte le plus, chaque zone en plus retire un peu), de ta Récupération en cours et de ton ressenti après les exercices. Une douleur ancienne pèse de moins en moins.",
  },
  nutrition: {
    label: 'Nutrition',
    short: 'NUT',
    explain:
      "Ton alimentation : protéines et énergie par rapport aux objectifs calculés pour ton profil et ton objectif (prise de masse, sèche…), équilibre glucides/lipides, et hydratation par rapport à ton besoin estimé (activité, chaleur). Aujourd'hui, l'objectif est ramené à l'heure qu'il est.",
  },
};

// ───────────────────────── outils ─────────────────────────

function watchFreshness(ctx: OpContext, date: ISODate, dataAge = 0) {
  const byAge = ageFreshness(dataAge);
  const h = date === ctx.today ? hoursSince(ctx.lastWatchSync, ctx.now) : 0;
  const freshness = Math.min(byAge, freshnessFactor(h));
  const days = date === ctx.today ? Math.floor(h / 24) : dataAge;
  return {
    freshness,
    freshnessReason:
      h === Infinity ? 'Aucune montre synchronisée' : days >= 1 ? `Pas de sync depuis ${days} jour${days > 1 ? 's' : ''}` : 'Données de la veille',
  };
}

function watchProvisional(ctx: OpContext, date: ISODate) {
  if (date !== ctx.today) return false;
  // Provisoire si un capteur actif utilisé aujourd'hui (sommeil, cœur ou activité) est en calibration
  const used = Object.values(ctx.resolution.days.get(date)?.used ?? {});
  return ctx.store.devices.some((d) => d.operatorId === ctx.operatorId && d.active && d.kind !== 'cgm' && (used.includes(d.id) || !used.length) && (calibrationStatus(d, ctx.now)?.inProgress ?? false));
}

/**
 * Données montre manquantes aujourd'hui : on reprend la valeur la plus récente (≤ 3 jours)
 * et la confiance baisse avec son âge. Au-delà, la composante est « manquante ».
 */
export const CARRY_FORWARD_DAYS = 3;
function recent<T>(map: Map<ISODate, T>, date: ISODate, predicate?: (v: T) => boolean): { v: T; age: number } | null {
  for (let i = 0; i <= CARRY_FORWARD_DAYS; i++) {
    const v = map.get(addDays(date, -i));
    if (v !== undefined && (!predicate || predicate(v))) return { v, age: i };
  }
  return null;
}
const ageFreshness = (age: number) => (age === 0 ? 1 : age === 1 ? 0.7 : age === 2 ? 0.45 : 0.3);

/** Ligne de base personnelle sur 28 jours (hors jour courant). */
function baseline(ctx: OpContext, date: ISODate, pick: (d: ISODate) => number | undefined) {
  const xs: number[] = [];
  for (let i = 1; i <= 28; i++) {
    const v = pick(addDays(date, -i));
    if (v !== undefined && Number.isFinite(v)) xs.push(v);
  }
  return xs.length >= 5 ? mean(xs) : undefined;
}

/** Fraction de la journée alimentaire écoulée (7 h → 21 h), pour ne pas pénaliser le matin. */
export function dayFraction(ctx: OpContext, date: ISODate) {
  if (date !== ctx.today) return 1;
  const h = localHour(ctx.now, ctx.profile.timeZone);
  return clamp((h - 7) / 14, 0.15, 1);
}

// ───────────────────────── SOMMEIL ─────────────────────────

const hasSleepDuration = (s: { totals: { deep: number; light: number; rem: number } }) => s.totals.deep + s.totals.light + s.totals.rem > 0;

export function scoreSommeil(ctx: OpContext, date: ISODate): ScoreResult {
  const found = recent(ctx.sleeps, date, hasSleepDuration);
  const s = found?.v;
  const nap = found?.age === 0 ? ctx.naps.get(date) : undefined;
  const need = ctx.targets.sleepMin;
  let duration: number | null = null;
  let phases: number | null = null;
  let efficiency: number | null = null;
  if (s) {
    const asleep = s.totals.deep + s.totals.light + s.totals.rem + Math.min(30, nap ? nap.totals.light + nap.totals.deep : 0);
    duration = asleep >= need ? 100 : 100 - ((need - asleep) / need) * 140;
    const deepPct = s.totals.deep / Math.max(1, asleep);
    const remPct = s.totals.rem / Math.max(1, asleep);
    if (!s.stagesUnknown) {
      phases = 50 * Math.min(1, deepPct / 0.18) + 50 * Math.min(1, remPct / 0.22);
      const eff = asleep / (asleep + s.totals.awake);
      efficiency = ((eff - 0.75) / 0.2) * 100;
    }
  }
  // Régularité : écart-type de l'heure de coucher sur 7 nuits.
  const bedtimes: number[] = [];
  for (let i = 0; i < 7; i++) {
    const x = ctx.sleeps.get(addDays(date, -i));
    if (!x || !hasSleepDuration(x)) continue;
    let h = localHour(new Date(x.start), ctx.profile.timeZone);
    if (h < 12) h += 24;
    bedtimes.push(h * 60);
  }
  const regularity = bedtimes.length >= 3 ? 100 - (sd(bedtimes) - 15) * 1.5 : null;
  const feeling = s?.wakeFeeling ? (s.wakeFeeling - 1) * 25 : null;

  const asleepMin = s ? s.totals.deep + s.totals.light + s.totals.rem : 0;
  const components: Component[] = [
    { id: 'duration', label: 'Durée', weight: 35, value: duration, origin: 'auto', hint: s ? `${Math.floor(asleepMin / 60)} h ${String(asleepMin % 60).padStart(2, '0')} pour un besoin de ${Math.round(need / 60)} h` : 'Nuit non reçue' },
    { id: 'phases', label: 'Profond & paradoxal', weight: 25, value: phases, origin: 'auto', hint: s?.stagesUnknown ? 'Phases inconnues (saisie manuelle)' : s ? `Profond ${s.totals.deep} min · paradoxal ${s.totals.rem} min` : '—' },
    { id: 'efficiency', label: 'Continuité', weight: 15, value: efficiency, origin: 'auto', hint: s ? `${s.totals.awake} min éveillé pendant la nuit` : '—' },
    { id: 'regularity', label: 'Régularité', weight: 15, value: regularity, origin: 'auto', hint: bedtimes.length >= 3 ? `Coucher à ±${Math.round(sd(bedtimes))} min sur 7 nuits` : 'Pas assez de nuits' },
    { id: 'feeling', label: 'Ressenti au réveil', weight: 10, value: feeling, origin: 'manual', hint: s?.wakeFeeling ? 'Noté dans l’historique Sommeil' : 'Facultatif : note-le dans l’historique Sommeil' },
  ];
  return aggregate('sommeil', components, { ...watchFreshness(ctx, date, found?.age ?? 0), provisional: watchProvisional(ctx, date) });
}

// ───────────────────────── FORME ─────────────────────────

const dailyLoad = (ctx: OpContext, d: ISODate) => (ctx.activities.get(d) ?? []).reduce((a, x) => a + x.load, 0);

export function acwr(ctx: OpContext, date: ISODate) {
  const loads = (n: number) => {
    let sum = 0;
    let have = 0;
    for (let i = 1; i <= n; i++) {
      const d = addDays(date, -i);
      if (ctx.dailies.has(d) || ctx.activities.has(d)) have++;
      sum += dailyLoad(ctx, d);
    }
    return { avg: sum / n, have };
  };
  const acute = loads(7);
  const chronic = loads(28);
  if (acute.have < 4 || chronic.have < 14 || chronic.avg <= 0) return null;
  return { acute: round(acute.avg), chronic: round(chronic.avg), ratio: round(acute.avg / chronic.avg, 2) };
}

export function scoreForme(ctx: OpContext, date: ISODate): ScoreResult {
  const nightF = recent(ctx.sleeps, date);
  const night = nightF?.v;
  const todayF = recent(ctx.dailies, date);
  const today = todayF?.v;
  const yesterday = recent(ctx.dailies, addDays(date, -1))?.v;
  const dataAge = nightF?.age ?? todayF?.age ?? 0;
  const hrvBase = baseline(ctx, date, (d) => ctx.sleeps.get(d)?.avgHrv);
  const rhrBase = baseline(ctx, date, (d) => ctx.sleeps.get(d)?.restingHr ?? ctx.dailies.get(d)?.restingHr);
  const hrv = night?.avgHrv;
  const rhr = night?.restingHr ?? today?.restingHr;

  const hrvS = hrv !== undefined && hrvBase ? 70 + (hrv / hrvBase - 1) * 150 : null;
  const rhrS = rhr !== undefined && rhrBase ? 80 - (rhr - rhrBase) * 6 : null;
  const energy = today?.bodyBatteryHigh ?? null;
  const a = acwr(ctx, date);
  let loadS: number | null = null;
  if (a) loadS = a.ratio < 0.8 ? 100 - (0.8 - a.ratio) * 120 : a.ratio > 1.3 ? 100 - (a.ratio - 1.3) * 200 : 100;
  const steps = yesterday?.steps;
  // Régularité : séances des 7 derniers jours vs objectif hebdomadaire (au-delà de l'objectif : pas de bonus)
  let sessions7 = 0;
  // Régularité : séances réellement faites sur 7 jours glissants, AUJOURD'HUI COMPRIS (une séance du matin compte tout de suite).
  // La récupération (VFC, FC repos, énergie, charge) reste évaluée sur les jours précédents : l'effort du jour se voit demain.
  for (let i = 0; i < 7; i++) sessions7 += (ctx.activities.get(addDays(date, -i)) ?? []).filter((a) => a.durationMin >= 20).length;
  const regS = ctx.targets.sessionsPerWeek > 0 ? Math.min(100, (100 * sessions7) / ctx.targets.sessionsPerWeek) : null;
  const stepsS = steps !== undefined ? (100 * steps) / ctx.targets.steps : null;

  const components: Component[] = [
    { id: 'hrv', label: 'VFC vs ta base', weight: 30, value: hrvS, origin: 'auto', hint: hrv !== undefined && hrvBase ? `${Math.round(hrv)} ms (base ${Math.round(hrvBase)} ms)` : 'VFC de la nuit non reçue' },
    { id: 'rhr', label: 'FC au repos', weight: 15, value: rhrS, origin: 'auto', hint: rhr !== undefined && rhrBase ? `${Math.round(rhr)} bpm (base ${Math.round(rhrBase)} bpm)` : '—' },
    { id: 'energy', label: 'Énergie au réveil', weight: 15, value: energy, origin: 'auto', hint: energy !== null ? `Body Battery / recharge : ${Math.round(energy)}` : '—' },
    { id: 'load', label: 'Équilibre de charge', weight: 20, value: loadS, origin: 'auto', hint: a ? `Charge 7 j / 28 j = ${String(a.ratio).replace('.', ',')} (zone idéale 0,8 – 1,3)` : 'Historique insuffisant' },
    { id: 'steps', label: 'Activité d\'hier', weight: 10, value: stepsS, origin: 'auto', hint: steps !== undefined ? `${steps.toLocaleString('fr-FR')} pas sur ${ctx.targets.steps.toLocaleString('fr-FR')}` : '—' },
    { id: 'regularity', label: 'Séances vs objectif', weight: 10, value: regS, origin: 'auto', hint: `${sessions7} séance${sessions7 > 1 ? 's' : ''} sur 7 jours (aujourd'hui compris), objectif ${ctx.targets.sessionsPerWeek}` },
  ];
  return aggregate('forme', components, { ...watchFreshness(ctx, date, dataAge), provisional: watchProvisional(ctx, date) });
}

// ───────────────────────── DOULEUR ─────────────────────────

export function activeInjuries(ctx: OpContext, date: ISODate) {
  return ctx.injuries.filter((i) => i.occurredOn <= date && i.status === 'active');
}

export function scoreDouleur(ctx: OpContext, date: ISODate): ScoreResult {
  // Dernière déclaration par zone, sur 7 jours, atténuée avec l'âge.
  const recent = ctx.checkins.filter((c) => c.date <= date && daysBetween(c.date, date) <= 7);
  const lastCheckin = recent[0];
  const byZone = new Map<string, { intensity: number; age: number }>();
  for (const c of recent) {
    for (const p of c.pains) if (!byZone.has(p.zone)) byZone.set(p.zone, { intensity: p.intensity, age: daysBetween(c.date, date) });
    // « Rien à signaler » efface les douleurs déclarées avant
    if (c.noPain) break;
  }
  let declared: number | null = null;
  if (lastCheckin) {
    const effective = [...byZone.values()].map((z) => z.intensity * (z.age === 0 ? 1 : z.age === 1 ? 0.85 : 0.7));
    const worst = effective.length ? Math.max(...effective) : 0;
    declared = 100 - worst * 18 - Math.max(0, effective.length - 1) * 4;
  }

  const injuries = activeInjuries(ctx, date);
  let injuryS: number = 100;
  if (injuries.length) {
    const worst = injuries.reduce((a, b) => (b.severity > a.severity ? b : a));
    const plan = ctx.plans.find((p) => p.injuryId === worst.id);
    // Avancement du Plan de retour : phase terminée = 1, phase en cours = 0,5.
    const progress = plan
      ? plan.phases.reduce((a, p) => a + (p.status === 'done' ? 1 : p.status === 'current' ? 0.5 : 0), 0) / plan.phases.length
      : 0;
    injuryS = ({ 1: 70, 2: 45, 3: 20 } as const)[worst.severity] + 30 * progress;
  }

  const hasPlan = ctx.plans.some((p) => injuries.some((i) => i.id === p.injuryId));
  const rehab = ctx.completions.filter((c) => c.date <= date && daysBetween(c.date, date) <= 3);
  const rehabS: number | null | 'na' = !hasPlan ? 'na' : rehab.length ? 100 - mean(rehab.map((r) => r.painAfter)) * 18 : null;

  const ageDays = lastCheckin ? daysBetween(lastCheckin.date, date) : Infinity;
  const freshness = ageDays <= 1 ? 1 : ageDays <= 3 ? 0.7 : ageDays <= 7 ? 0.45 : 0.25;
  const components: Component[] = [
    {
      id: 'declared',
      label: 'Douleurs signalées',
      weight: 60,
      value: declared,
      origin: 'manual',
      hint: !lastCheckin ? 'Aucun check-in récent' : byZone.size ? `${byZone.size} zone${byZone.size > 1 ? 's' : ''} signalée${byZone.size > 1 ? 's' : ''}` : 'Aucune douleur signalée',
    },
    { id: 'injury', label: 'Récupération en cours', weight: 25, value: injuryS, origin: 'manual', hint: injuries.length ? injuries.map((i) => i.label).join(', ') : 'Aucune blessure active' },
    { id: 'rehab', label: 'Ressenti après exercices', weight: 15, value: rehabS, origin: 'manual', hint: rehab.length ? `${rehab.length} séance${rehab.length > 1 ? 's' : ''} sur 3 jours` : 'Pas de séance récente' },
  ];
  return aggregate('douleur', components, {
    freshness: date === ctx.today ? freshness : 1,
    freshnessReason: lastCheckin ? `Dernier check-in il y a ${ageDays} jours` : 'Pas encore de check-in',
    provisional: false,
  });
}

// ───────────────────────── NUTRITION ─────────────────────────

export function scoreNutrition(ctx: OpContext, date: ISODate): ScoreResult {
  const meals = ctx.meals.get(date) ?? [];
  const t = ctx.targets;
  const frac = dayFraction(ctx, date);
  const tot = mealTotals(meals);
  const hyd = estimateHydration(ctx, date);
  const hasMeals = meals.length > 0;

  const proteinS = hasMeals ? (100 * tot.proteinG) / (t.proteinG * frac) : null;
  let kcalS: number | null = null;
  let macroS: number | null = null;
  if (hasMeals) {
    // Fenêtre idéale selon l'objectif (ex. sèche 88-103 %, prise de masse 95-115 %)
    const [lo, hi] = KCAL_WINDOW[ctx.profile.goal.type];
    const r = tot.kcal / (t.kcal * frac);
    kcalS = r < lo ? 100 - (lo - r) * 150 : r > hi ? 100 - (r - hi) * 200 : 100;
    const carbPct = (tot.carbsG * 4) / Math.max(1, tot.kcal);
    const fatPct = (tot.fatG * 9) / Math.max(1, tot.kcal);
    const tCarb = (t.carbsG * 4) / t.kcal;
    const tFat = (t.fatG * 9) / t.kcal;
    macroS = 100 - (Math.abs(carbPct - tCarb) + Math.abs(fatPct - tFat)) * 200;
  }
  const hydS = hyd.drunkMl > 0 ? (100 * hyd.drunkMl) / (hyd.drinkTargetMl * frac) : null;

  const components: Component[] = [
    { id: 'protein', label: 'Protéines', weight: 30, value: proteinS, origin: 'estimated', hint: hasMeals ? `${Math.round(tot.proteinG)} g sur ${t.proteinG} g` : 'Aucun repas photographié' },
    { id: 'kcal', label: 'Énergie', weight: 20, value: kcalS, origin: 'estimated', hint: hasMeals ? `${Math.round(tot.kcal)} kcal sur ${t.kcal}` : '—' },
    { id: 'macros', label: 'Équilibre glucides / lipides', weight: 20, value: macroS, origin: 'estimated', hint: hasMeals ? `G ${Math.round(tot.carbsG)} g · L ${Math.round(tot.fatG)} g` : '—' },
    { id: 'hydration', label: 'Hydratation', weight: 30, value: hydS, origin: 'estimated', hint: hyd.drunkMl ? `${(hyd.drunkMl / 1000).toFixed(1).replace('.', ',')} L bu · à boire ${(hyd.drinkTargetMl / 1000).toFixed(1).replace('.', ',')} L` : 'Aucune boisson notée' },
  ];
  return aggregate('nutrition', components, { freshness: 1, provisional: false });
}

// ───────────────────────── SANTÉ ─────────────────────────

export function scoreSante(ctx: OpContext, date: ISODate, parts?: Partial<Record<ScoreKey, ScoreResult>>): ScoreResult {
  const sommeil = parts?.sommeil ?? scoreSommeil(ctx, date);
  const douleur = parts?.douleur ?? scoreDouleur(ctx, date);
  const nutrition = parts?.nutrition ?? scoreNutrition(ctx, date);
  const stressF = recent(ctx.dailies, addDays(date, -1));
  const stressRaw = stressF?.v.avgStress ?? ctx.dailies.get(date)?.avgStress;
  const mood = ctx.checkins.find((c) => c.date <= date && daysBetween(c.date, date) <= 1 && c.mood)?.mood;

  const injuries = activeInjuries(ctx, date);
  const plan = ctx.plans.find((p) => injuries.some((i) => i.id === p.injuryId));
  let rehab: number | null | 'na' = 'na';
  if (plan) {
    const current = plan.phases.find((p) => p.status === 'current');
    const perDay = current?.exerciseIds.length ?? 0;
    if (perDay) {
      let done = 0;
      for (let i = 1; i <= 7; i++) {
        const d = addDays(date, -i);
        done += Math.min(perDay, ctx.completions.filter((c) => c.date === d).length);
      }
      rehab = (100 * done) / (perDay * 7);
    }
  }

  const components: Component[] = [
    { id: 'stress', label: 'Stress', weight: 25, value: stressRaw !== undefined ? 100 - stressRaw : null, origin: 'auto', hint: stressRaw !== undefined ? `Stress moyen ${Math.round(stressRaw)}/100` : 'Non mesuré par cet appareil' },
    { id: 'mood', label: 'Humeur', weight: 15, value: mood ? (mood - 1) * 25 : null, origin: 'manual', hint: mood ? 'Ressenti noté après séance' : 'Facultatif : ressenti après séance' },
    { id: 'sommeil', label: 'Sommeil', weight: 20, value: sommeil.value, origin: 'auto', hint: 'Score Sommeil' },
    { id: 'douleur', label: 'Douleur', weight: 15, value: douleur.value, origin: 'manual', hint: 'Score Douleur' },
    { id: 'nutrition', label: 'Nutrition', weight: 10, value: nutrition.value, origin: 'estimated', hint: 'Score Nutrition' },
    { id: 'rehab', label: 'Plan de retour suivi', weight: 15, value: rehab, origin: 'manual', hint: plan ? 'Exercices validés sur 7 jours' : '—' },
  ];
  return aggregate('sante', components, { ...watchFreshness(ctx, date, stressF?.age ?? 0), provisional: sommeil.provisional });
}

// ───────────────────────── Ensemble, tendance, historique ─────────────────────────

export function scoresForDate(ctx: OpContext, date: ISODate): Record<ScoreKey, ScoreResult> {
  const sommeil = scoreSommeil(ctx, date);
  const forme = scoreForme(ctx, date);
  const douleur = scoreDouleur(ctx, date);
  const nutrition = scoreNutrition(ctx, date);
  const sante = scoreSante(ctx, date, { sommeil, douleur, nutrition });
  return { sante, forme, sommeil, douleur, nutrition };
}

export type TrendDir = 'up' | 'down' | 'flat';

/** Tendance 7 jours : écart entre la valeur du jour et la moyenne des 7 jours précédents (seuil ±3). */
export function trend(current: number | null, previous: Array<number | null>): { dir: TrendDir; delta: number | null } {
  const xs = previous.filter((x): x is number => x !== null);
  if (current === null || xs.length < 3) return { dir: 'flat', delta: null };
  const delta = round(current - mean(xs));
  return { dir: delta >= 3 ? 'up' : delta <= -3 ? 'down' : 'flat', delta };
}

export function scoreHistory(ctx: OpContext, endDate: ISODate, days: number) {
  const out: Array<{ date: ISODate; scores: Record<ScoreKey, ScoreResult> }> = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = addDays(endDate, -i);
    out.push({ date: d, scores: scoresForDate(ctx, d) });
  }
  return out;
}
