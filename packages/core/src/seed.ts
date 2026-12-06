/**
 * Données fictives réalistes (30 jours) : 3 opérateurs, 1 médecin, 1 chef (v2).
 *  - VIPER (Lucas) : en forme, montre Garmin, photographie ses repas, saisit régulièrement.
 *  - ATLAS (Karim) : entorse du genou gauche il y a 12 jours, Plan de retour en cours,
 *    vient de passer de Garmin à Polar → calibration jour 5/7.
 *  - GHOST (Thomas) : ne saisit jamais rien, montre non synchronisée depuis 3 jours.
 * Les données montre passent par les VRAIS adaptateurs (payloads natifs → format interne).
 */
import { mockGarminPayloads } from './providers/garmin';
import { mockPolarPayloads } from './providers/polar';
import { mockOuraPayloads } from './providers/oura';
import { learnModels } from './normalization';
import type { SimDay } from './providers/sim';
import { generateReturnPlan, planCalendarItems } from './rehab';
import { emptyStore, ingest, type DataStore } from './store';
import type {
  Activity,
  CalendarItem,
  CheckIn,
  Device,
  DrinkPreset,
  Goal,
  ISODate,
  PersonalInfo,
  Meal,
  MealItem,
  OperatorProfile,
  TimelineEvent,
  User,
  WidgetPref,
} from './types';
import { FOOD_DB, type FoodKey } from './nutrition';
import { DEFAULT_PERSONAL } from './goals';
import { addDays, atTime, clamp, hashString, rng, toISODate, type Rng } from './util';

export const DEFAULT_LAYOUT: WidgetPref[] = [
  { id: 'scores', visible: true },
  { id: 'checkin', visible: true },
  { id: 'glucose', visible: true },
  { id: 'sleep', visible: true },
  { id: 'protein', visible: true },
  { id: 'intake', visible: true },
  { id: 'events', visible: true },
  { id: 'calendar', visible: true },
];

export const DEMO_IDS = {
  lucas: 'op_lucas',
  karim: 'op_karim',
  thomas: 'op_thomas',
  /** Nouvel arrivant : pas encore d'onboarding (montre, consentement, profil, objectif). */
  hugo: 'op_hugo',
  /** Vrai opérateur : montre Garmin synchronisée en direct (clé personnelle côté serveur), aucune donnée fictive. */
  zev: 'op_zev',
  doc: 'doc_morel',
  chief: 'chief_dubois',
} as const;

const DAYS = 30;

type ActTpl = SimDay['activities'][number];
const RUN: ActTpl = { type: 'run', label: 'Course fractionnée', durationMin: 55, avgHr: 152, kcal: 640, load: 0, startHour: 7.2 };
const STRENGTH: ActTpl = { type: 'strength', label: 'Force · bas du corps', durationMin: 60, avgHr: 124, kcal: 420, load: 0, startHour: 17.5 };
const COMBAT: ActTpl = { type: 'combat', label: 'Close-combat', durationMin: 70, avgHr: 148, kcal: 720, load: 0, startHour: 10 };
const HIKE: ActTpl = { type: 'hike', label: 'Marche lestée 12 kg', durationMin: 95, avgHr: 128, kcal: 760, load: 0, startHour: 8 };
const MOBILITY: ActTpl = { type: 'mobility', label: 'Mobilité', durationMin: 30, avgHr: 92, kcal: 110, load: 0, startHour: 18 };
const REHAB: ActTpl = { type: 'mobility', label: 'Séance Récup genou', durationMin: 25, avgHr: 98, kcal: 90, load: 0, startHour: 18 };
const BIKE: ActTpl = { type: 'bike', label: 'Vélo home-trainer', durationMin: 35, avgHr: 118, kcal: 280, load: 0, startHour: 12.5 };

const WEEK_LUCAS: ActTpl[][] = [[MOBILITY], [RUN, STRENGTH], [COMBAT], [RUN], [STRENGTH, COMBAT], [HIKE], [RUN, STRENGTH]];
const WEEK_THOMAS: ActTpl[][] = [[], [RUN], [STRENGTH], [], [COMBAT], [HIKE], []];
const WEEK_KARIM: ActTpl[][] = [[MOBILITY], [RUN], [STRENGTH, COMBAT], [RUN], [STRENGTH], [HIKE], []];

const jitterActs = (acts: ActTpl[], r: Rng): ActTpl[] =>
  acts.map((a) => ({
    ...a,
    durationMin: Math.round(a.durationMin * r.range(0.85, 1.15)),
    avgHr: Math.round((a.avgHr ?? 120) + r.normal(0, 4)),
    kcal: Math.round((a.kcal ?? 200) * r.range(0.85, 1.15)),
    startHour: a.startHour + r.range(-0.4, 0.4),
  }));

/** Ne garde que la partie de la journée déjà écoulée (pour « aujourd'hui »). */
function truncateToNow(day: SimDay, now: Date, isToday: boolean): SimDay {
  if (!isToday) return day;
  const h = now.getHours() + now.getMinutes() / 60;
  const frac = clamp((h - 6) / 16, 0.05, 1, );
  return {
    ...day,
    steps: Math.round(day.steps * frac),
    activeKcal: Math.round(day.activeKcal * frac),
    energyLow: Math.round(day.energyHigh - (day.energyHigh - day.energyLow) * frac),
    activities: day.activities.filter((a) => a.startHour + a.durationMin / 60 <= h),
  };
}

function ambientTemp(date: ISODate, r: Rng) {
  // Déploiement en zone chaude (fictif) : 21-33 °C.
  return Math.round((27 + 4 * Math.sin(hashString(date) % 360) + r.normal(0, 1.5)) * 10) / 10;
}

// ───────────────────────── Repas ─────────────────────────

const MENUS: Record<'breakfast' | 'lunch' | 'snack' | 'dinner', FoodKey[][]> = {
  breakfast: [
    ['oats', 'skyr', 'banana', 'coffee'],
    ['eggs', 'bread', 'coffee'],
    ['skyr', 'oats', 'almonds'],
  ],
  lunch: [
    ['chicken', 'rice', 'broccoli'],
    ['salmon', 'sweetpotato', 'salad'],
    ['beef', 'pasta', 'salad'],
    ['wrap', 'apple'],
    ['tuna', 'quinoa', 'salad'],
  ],
  snack: [
    ['shake', 'banana'],
    ['cheese', 'dates'],
    ['shake', 'almonds'],
  ],
  dinner: [
    ['salmon', 'quinoa', 'broccoli'],
    ['lentils', 'eggs', 'salad'],
    ['chicken', 'sweetpotato', 'broccoli'],
    ['pizza', 'salad'],
    ['burger', 'fries'],
  ],
};
const MEAL_TIME = { breakfast: 7.5, lunch: 12.6, snack: 16.4, dinner: 20.1 };
const MEAL_LABEL = { breakfast: 'Petit-déj', lunch: 'Déjeuner', snack: 'Collation', dinner: 'Dîner' };

function makeMeal(opId: string, date: ISODate, slot: keyof typeof MENUS, r: Rng, cheatOk: boolean): Meal {
  let menus = MENUS[slot];
  if (!cheatOk) menus = menus.filter((m) => !m.includes('pizza') && !m.includes('burger'));
  const menu = r.pick(menus);
  const at = atTime(date, MEAL_TIME[slot] + r.range(-0.4, 0.4));
  const items: MealItem[] = menu.map((k, i) => ({
    id: `${opId}_${date}_${slot}_${i}`,
    ...FOOD_DB[k],
    portion: r.pick([0.75, 1, 1, 1, 1.25, 1.5]),
    confidence: Math.round(r.range(0.72, 0.97) * 100) / 100,
  }));
  return {
    id: `meal_${opId}_${date}_${slot}`,
    operatorId: opId,
    date,
    at: at.toISOString(),
    label: MEAL_LABEL[slot],
    photo: { emoji: items[0].emoji, hue: hashString(menu.join()) % 40 },
    items,
    origin: 'estimated',
    correctedByOperator: r.chance(0.25),
    source: 'seed',
    analyzer: 'mock',
  };
}

export const DEFAULT_DRINKS: DrinkPreset[] = [
  { id: 'drink_bottle', label: 'Ma gourde', ml: 1000, electrolytes: false, icon: 'bottle' },
  { id: 'drink_glass', label: 'Un verre', ml: 250, electrolytes: false, icon: 'glass' },
  { id: 'drink_elec', label: 'Verre + électrolytes', ml: 500, electrolytes: true, icon: 'electrolytes' },
];

/** Check-in après chaque séance terminée (ressenti + douleurs éventuelles). */
function postSessionCheckins(s: DataStore, opId: string, date: ISODate, r: Rng, pick: (a: { type: string; label: string }) => { mood: 1 | 2 | 3 | 4 | 5; pains: CheckIn['pains'] } | null) {
  for (const a of s.activities.filter((x) => x.operatorId === opId && x.date === date)) {
    const res = pick(a);
    if (!res) continue;
    const end = new Date(new Date(a.start).getTime() + (a.durationMin + r.int(5, 40)) * 60_000);
    s.checkins.push({
      id: `chk_${a.id}`,
      operatorId: opId,
      date,
      at: end.toISOString(),
      mood: res.mood,
      pains: res.pains,
      noPain: res.pains.length === 0,
      activityId: a.id,
      context: 'post_session',
      addedBy: { role: 'operator', userId: opId },
    });
  }
}

// ───────────────────────── Construction ─────────────────────────

export function buildDemoStore(now = new Date()): DataStore {
  const s = emptyStore();
  const today = toISODate(now);
  const nowH = now.getHours() + now.getMinutes() / 60;
  const start = addDays(today, -(DAYS - 1));
  const ago = (days: number, hour = 9) => atTime(addDays(today, -days), hour).toISOString();

  const users: User[] = [
    { id: DEMO_IDS.lucas, role: 'operator', firstName: 'Lucas', lastName: 'Martin', callsign: 'VIPER', teamId: 'team_alpha', avatarHue: 8 },
    { id: DEMO_IDS.karim, role: 'operator', firstName: 'Karim', lastName: 'Benali', callsign: 'ATLAS', teamId: 'team_alpha', avatarHue: 28 },
    { id: DEMO_IDS.thomas, role: 'operator', firstName: 'Thomas', lastName: 'Leroy', callsign: 'GHOST', teamId: 'team_alpha', avatarHue: 350 },
    { id: DEMO_IDS.hugo, role: 'operator', firstName: 'Hugo', lastName: 'Petit', callsign: 'NOVA', teamId: 'team_alpha', avatarHue: 200 },
    { id: DEMO_IDS.zev, role: 'operator', firstName: 'Zev', lastName: 'H.', callsign: 'ZEV', teamId: 'team_alpha', avatarHue: 160 },
    { id: DEMO_IDS.doc, role: 'doc', firstName: 'Claire', lastName: 'Morel', teamId: 'team_alpha' },
    { id: DEMO_IDS.chief, role: 'chief', firstName: 'Marc', lastName: 'Dubois', teamId: 'team_alpha' },
  ];
  s.users = users;

  const profile = (userId: string, personal: PersonalInfo, goal: Goal, onboarded = true): OperatorProfile => ({
    userId,
    docId: DEMO_IDS.doc,
    personal,
    goal,
    drinks: DEFAULT_DRINKS.map((d) => ({ ...d })),
    layout: DEFAULT_LAYOUT.map((w) => ({ ...w })),
    notifications: { enabled: true, maxPerDay: 3 },
    onboardedAt: onboarded ? ago(60) : null,
  });
  s.profiles = [
    profile(DEMO_IDS.lucas, { sex: 'M', birthDate: '1996-04-12', heightCm: 180, weightKg: 78, bodyFatPct: 13, activityLevel: 'active', sessionsPerWeek: 6, diet: 'omnivore' }, { type: 'maintien', pace: 'standard', since: ago(40).slice(0, 10) }),
    profile(DEMO_IDS.karim, { sex: 'M', birthDate: '1991-09-03', heightCm: 184, weightKg: 84, activityLevel: 'active', sessionsPerWeek: 5, diet: 'halal' }, { type: 'reprise', pace: 'standard', since: injuryDateFor(today) }),
    profile(DEMO_IDS.thomas, { sex: 'M', birthDate: '1998-01-22', heightCm: 178, weightKg: 84, bodyFatPct: 20, activityLevel: 'active', sessionsPerWeek: 4, diet: 'omnivore' }, { type: 'seche', pace: 'standard', targetWeightKg: 79, since: ago(25).slice(0, 10) }),
    profile(DEMO_IDS.hugo, { ...DEFAULT_PERSONAL }, { type: 'maintien', pace: 'standard', since: today }, false),
    profile(DEMO_IDS.zev, { ...DEFAULT_PERSONAL }, { type: 'maintien', pace: 'standard', since: today }),
  ];

  s.consents = [DEMO_IDS.lucas, DEMO_IDS.karim, DEMO_IDS.thomas, DEMO_IDS.zev].map((operatorId) => ({
    operatorId,
    docId: DEMO_IDS.doc,
    scope: ['sleep', 'activity', 'heart', 'nutrition', 'glucose', 'pain', 'injuries'],
    grantedAt: ago(60),
    revokedAt: null,
    version: '1.0',
  }));

  const dev = (d: Omit<Device, 'calibrationEndsAt' | 'lastSyncAt' | 'active'> & { active?: boolean }): Device => ({
    ...d,
    active: d.active ?? true,
    calibrationEndsAt: new Date(new Date(d.pairedAt).getTime() + 7 * 86_400_000).toISOString(),
    lastSyncAt: null,
  });
  const polarPairedAt = new Date(atTime(addDays(today, -4), 10).getTime());
  s.devices = [
    dev({ id: 'dev_lucas_garmin', operatorId: DEMO_IDS.lucas, provider: 'garmin', kind: 'watch', model: 'Garmin Forerunner 965', pairedAt: ago(120) }),
    // Lucas porte aussi une bague : deux capteurs sur les mêmes nuits → arbitrage + facteurs appris par recouvrement
    dev({ id: 'dev_lucas_oura', operatorId: DEMO_IDS.lucas, provider: 'oura', kind: 'ring', model: 'Oura Ring 4', pairedAt: ago(60) }),
    dev({ id: 'dev_karim_garmin', operatorId: DEMO_IDS.karim, provider: 'garmin', kind: 'watch', model: 'Garmin Fenix 7', pairedAt: ago(200), active: false }),
    dev({ id: 'dev_karim_polar', operatorId: DEMO_IDS.karim, provider: 'polar', kind: 'watch', model: 'Polar Vantage V3', pairedAt: polarPairedAt.toISOString() }),
    dev({ id: 'dev_thomas_garmin', operatorId: DEMO_IDS.thomas, provider: 'garmin', kind: 'watch', model: 'Garmin Instinct 2X', pairedAt: ago(300) }),
    // Zev : vraie montre, données tirées de Garmin Connect à l'ouverture de l'app (pas de données générées)
    { ...dev({ id: 'dev_zev_garmin', operatorId: DEMO_IDS.zev, provider: 'garmin', kind: 'watch', model: 'Garmin · Connect', pairedAt: ago(30) }), link: 'garmin_personal' },
  ];

  const injuryDate = injuryDateFor(today);
  const thomasLastDay = addDays(today, -3);

  for (let i = 0; i < DAYS; i++) {
    const date = addDays(start, i);
    const isToday = date === today;
    const dow = new Date(`${date}T12:00:00`).getDay();
    const syncAt = (h: number) => (isToday ? new Date(Math.min(now.getTime(), atTime(date, h).getTime())) : atTime(date, 22.5));

    // ── VIPER ──
    {
      const r = rng(hashString(`lucas${date}`));
      const t = i / DAYS;
      const baseActs = isToday && !WEEK_LUCAS[dow].some((a) => a.startHour + a.durationMin / 60 <= nowH) ? [RUN, ...WEEK_LUCAS[dow]] : WEEK_LUCAS[dow];
      const acts = jitterActs(baseActs, r);
      const day: SimDay = {
        date,
        sleep: { bedtime: 22.8 + r.normal(0, 0.25), durationMin: 462 + r.normal(0, 22), deepPct: 0.19 + r.normal(0, 0.015), remPct: 0.23 + r.normal(0, 0.02), awakeMin: 16 + r.range(0, 12) },
        hrv: 78 + t * 6 + r.normal(0, 5),
        restingHr: 47.5 - t * 1.5 + r.normal(0, 1.2),
        steps: 12500 + r.normal(0, 2200),
        activeKcal: 750 + acts.reduce((a, x) => a + (x.kcal ?? 0), 0) * 0.6,
        stress: 22 + r.normal(0, 5),
        energyHigh: clamp(86 + r.normal(0, 6), 40, 100),
        energyLow: 22 + r.range(0, 10),
        ambientTempC: ambientTemp(date, r),
        activities: acts,
      };
      const d = truncateToNow(day, now, isToday);
      ingest(s, 'dev_lucas_garmin', 'push', mockGarminPayloads(d, r, 'lucas'), syncAt(7.3));
      ingest(s, 'dev_lucas_oura', 'pull', mockOuraPayloads(d, rng(hashString(`lucas-oura${date}`)), 'lucas'), syncAt(7.1));
      setTemp(s, DEMO_IDS.lucas, date, day.ambientTempC);

      // Repas, presque tous photographiés
      const meals: Meal[] = [];
      for (const slot of ['breakfast', 'lunch', 'snack', 'dinner'] as const) {
        if (isToday && MEAL_TIME[slot] + 0.5 > nowH) continue;
        if (r.chance(slot === 'snack' ? 0.7 : 0.93)) meals.push(makeMeal(DEMO_IDS.lucas, date, slot, r, r.chance(0.12)));
      }
      s.meals.push(...meals);

      // Boissons
      const drinks = isToday ? Math.floor(clamp(nowH - 7, 0, 14) / 3) : r.int(3, 5);
      for (let b = 0; b < drinks; b++) {
        const d = DEFAULT_DRINKS[b % 3 === 2 ? 2 : b % 3 === 1 ? 1 : 0];
        s.hydration.push({ id: `hyd_lucas_${date}_${b}`, operatorId: DEMO_IDS.lucas, at: atTime(date, 8 + b * 2.6).toISOString(), ml: d.ml, label: d.label, presetId: d.id, electrolytes: d.electrolytes, origin: 'manual' });
      }

      // Ressenti au réveil (facultatif) et check-in après chaque séance — la séance du jour reste à noter
      if (!isToday && r.chance(0.6)) setWakeFeeling(s, DEMO_IDS.lucas, date, r.pick([3, 4, 4, 5] as const));
      if (!isToday)
        postSessionCheckins(s, DEMO_IDS.lucas, date, r, (a) =>
          r.chance(0.85) ? { mood: r.pick([4, 4, 5, 5, 3] as const), pains: a.type === 'run' && r.chance(0.3) ? [{ zone: 'calf_r', intensity: r.pick([1, 2] as const) }] : [] } : null,
        );
    }

    // ── ATLAS ──
    {
      const r = rng(hashString(`karim${date}`));
      const sinceInjury = Math.round((new Date(`${date}T12:00:00`).getTime() - new Date(`${injuryDate}T12:00:00`).getTime()) / 86_400_000);
      const injured = sinceInjury >= 0;
      const rec = injured ? clamp(sinceInjury / 14, 0, 1) : 1; // 0 → 1 récupération
      let acts = injured ? (sinceInjury === 0 ? [{ ...COMBAT, durationMin: 25 }] : sinceInjury >= 5 ? [REHAB, ...(sinceInjury >= 8 && dow % 2 ? [BIKE] : [])] : []) : WEEK_KARIM[dow];
      acts = jitterActs(acts, r);
      const day: SimDay = {
        date,
        sleep: {
          bedtime: 23.1 + r.normal(0, 0.35),
          durationMin: injured ? 385 + rec * 40 + r.normal(0, 20) : 450 + r.normal(0, 22),
          deepPct: injured ? 0.12 + rec * 0.03 : 0.18,
          remPct: 0.2 + r.normal(0, 0.02),
          awakeMin: injured ? 48 - rec * 22 + r.range(0, 10) : 20 + r.range(0, 10),
        },
        hrv: injured ? 56 + rec * 7 + r.normal(0, 4) : 68 + r.normal(0, 5),
        restingHr: injured ? 55.5 - rec * 2 + r.normal(0, 1.2) : 51.5 + r.normal(0, 1.2),
        steps: injured ? 4200 + rec * 3500 + r.normal(0, 900) : 11200 + r.normal(0, 2000),
        activeKcal: injured ? 380 + rec * 200 : 700 + r.normal(0, 120),
        stress: injured ? 38 - rec * 8 + r.normal(0, 5) : 28 + r.normal(0, 5),
        energyHigh: clamp(injured ? 60 + rec * 15 + r.normal(0, 7) : 80 + r.normal(0, 6), 20, 100),
        energyLow: 18 + r.range(0, 10),
        ambientTempC: ambientTemp(date, r),
        activities: acts,
      };
      const d = truncateToNow(day, now, isToday);
      const usePolar = date >= toISODate(polarPairedAt);
      if (usePolar) ingest(s, 'dev_karim_polar', 'pull', mockPolarPayloads(d, r, 'karim'), syncAt(7.8));
      else ingest(s, 'dev_karim_garmin', 'push', mockGarminPayloads(d, r, 'karim'), syncAt(7.8));
      setTemp(s, DEMO_IDS.karim, date, day.ambientTempC);

      if (r.chance(0.6)) {
        for (const slot of ['lunch', 'dinner'] as const) {
          if (isToday && MEAL_TIME[slot] + 0.5 > nowH) continue;
          if (r.chance(0.7)) s.meals.push(makeMeal(DEMO_IDS.karim, date, slot, r, r.chance(0.2)));
        }
      }
      const drinks = isToday ? Math.floor(clamp(nowH - 8, 0, 14) / 5) : r.chance(0.55) ? r.int(1, 3) : 0;
      for (let b = 0; b < drinks; b++) {
        const d = DEFAULT_DRINKS[b % 2];
        s.hydration.push({ id: `hyd_karim_${date}_${b}`, operatorId: DEMO_IDS.karim, at: atTime(date, 9 + b * 4).toISOString(), ml: d.ml, label: d.label, presetId: d.id, electrolytes: d.electrolytes, origin: 'manual' });
      }

      const knee = () => clamp(Math.round(4.4 - sinceInjury * 0.22 + r.normal(0, 0.3)), 1, 5) as 1 | 2 | 3 | 4 | 5;
      if (!isToday) {
        if (r.chance(0.5)) setWakeFeeling(s, DEMO_IDS.karim, date, injured ? r.pick([2, 3, 3] as const) : r.pick([3, 4, 4] as const));
        postSessionCheckins(s, DEMO_IDS.karim, date, r, () =>
          r.chance(injured ? 0.9 : 0.5) ? { mood: injured ? r.pick([2, 3, 3, 4] as const) : r.pick([3, 4, 4, 5] as const), pains: injured ? [{ zone: 'knee_l', intensity: knee() }] : [] } : null,
        );
        // douleur signalée hors séance, depuis l'onglet Douleur
        if (injured && sinceInjury < 5 && r.chance(0.8))
          s.checkins.push({ id: `chk_karim_pain_${date}`, operatorId: DEMO_IDS.karim, date, at: atTime(date, 9).toISOString(), pains: [{ zone: 'knee_l', intensity: knee() }], context: 'pain_entry', addedBy: { role: 'operator', userId: DEMO_IDS.karim } });
      }
    }

    // ── GHOST ── (aucune saisie ; plus de sync depuis 3 jours)
    if (date <= thomasLastDay) {
      const r = rng(hashString(`thomas${date}`));
      const t = i / DAYS;
      const day: SimDay = {
        date,
        // L'Instinct 2X sous-estime le sommeil d'environ 20 % (valeur brute = 0,8 × réalité) :
        // la table du référentiel le corrige (×1,25) pour le rendre comparable à la référence.
        sleep: { bedtime: 24.3 + r.normal(0, 0.8), durationMin: (415 - t * 35 + r.normal(0, 35)) * 0.8, deepPct: 0.15 - t * 0.02, remPct: 0.19, awakeMin: 30 + t * 12 + r.range(0, 12) },
        hrv: 61 - t * 9 + r.normal(0, 5),
        restingHr: 55.5 + t * 4 + r.normal(0, 1.4),
        steps: 9200 - t * 2500 + r.normal(0, 2200),
        activeKcal: 600 + r.normal(0, 120),
        stress: 34 + t * 16 + r.normal(0, 6),
        energyHigh: clamp(72 - t * 20 + r.normal(0, 8), 15, 100),
        energyLow: 12 + r.range(0, 8),
        ambientTempC: ambientTemp(date, r),
        activities: jitterActs(WEEK_THOMAS[dow].filter(() => r.chance(1 - t * 0.5)), r),
      };
      ingest(s, 'dev_thomas_garmin', 'push', mockGarminPayloads(day, r, 'thomas'), date === thomasLastDay ? atTime(date, 8.1) : atTime(date, 22.5));
      setTemp(s, DEMO_IDS.thomas, date, day.ambientTempC);
    }
  }

  // ── Récupération ATLAS : blessure ajoutée par le médecin → Plan de retour généré ──
  const docAuthor = { role: 'doc' as const, userId: DEMO_IDS.doc };
  const injury = {
    id: 'inj_karim_knee',
    operatorId: DEMO_IDS.karim,
    zone: 'knee_l' as const,
    label: 'Entorse genou gauche (LCM)',
    severity: 2 as const,
    occurredOn: injuryDate,
    addedBy: docAuthor,
    status: 'active' as const,
    returnPlanId: 'plan_inj_karim_knee',
  };
  s.injuries.push(injury);
  const plan = generateReturnPlan(injury, docAuthor, today, now);
  s.plans.push(plan);
  s.calendar.push(...planCalendarItems(plan, today));
  // Séances validées (manquée hier et avant-hier → signal « rééducation non suivie » côté médecin)
  for (const ph of plan.phases.filter((p) => p.status !== 'upcoming')) {
    for (let d = ph.startDate; d < ph.targetDate && d < today; d = addDays(d, 1)) {
      const r = rng(hashString(`rehab${d}`));
      if (d >= addDays(today, -2) || r.chance(0.12)) continue;
      ph.exerciseIds.forEach((exerciseId, k) =>
        s.completions.push({
          id: `cmp_${d}_${k}`,
          operatorId: DEMO_IDS.karim,
          exerciseId,
          date: d,
          at: atTime(d, 18.3 + k * 0.1).toISOString(),
          painAfter: clamp(Math.round(3.5 - (new Date(d).getTime() - new Date(injuryDate).getTime()) / 86_400_000 / 5 + r.normal(0, 0.4)), 0, 5) as 0 | 1 | 2 | 3 | 4 | 5,
        }),
      );
    }
  }

  // ── Journal d'événements ──
  const ev = (operatorId: string, at: string, kind: TimelineEvent['kind'], title: string, addedBy: TimelineEvent['addedBy'], detail?: string): TimelineEvent => ({
    id: `evt_${hashString(operatorId + at + title)}`,
    operatorId,
    at,
    kind,
    title,
    addedBy,
    detail,
  });
  const lucasA = { role: 'operator' as const, userId: DEMO_IDS.lucas };
  const karimA = { role: 'operator' as const, userId: DEMO_IDS.karim };
  s.events.push(
    ev(DEMO_IDS.lucas, ago(0, 7.5), 'exercise_done', 'Mobilité matinale validée', lucasA),
    ev(DEMO_IDS.lucas, ago(2, 18), 'instruction', 'Semaine allégée avant le test physique', docAuthor, 'Charge −20 % jusqu’à vendredi, sommeil prioritaire.'),
    ev(DEMO_IDS.lucas, ago(4, 20), 'badge', 'Badge « Série de 21 jours »', { role: 'system' }),
    ev(DEMO_IDS.lucas, ago(9, 9.5), 'checkup', 'Check-up trimestriel effectué', docAuthor),
    ev(DEMO_IDS.lucas, ago(11, 19), 'note', 'Mollet droit un peu raide après fractionné', lucasA),

    ev(DEMO_IDS.karim, ago(1, 18.4), 'exercise_done', 'Élévations jambe tendue validées', karimA, 'Ressenti : 2/5'),
    ev(DEMO_IDS.karim, ago(4, 10), 'device_paired', 'Polar Vantage V3 appairée · calibration lancée', karimA),
    ev(DEMO_IDS.karim, ago(7, 8), 'plan_updated', 'Plan de retour : phase « Remobiliser »', { role: 'system' }),
    ev(DEMO_IDS.karim, ago(8, 15), 'instruction', 'Pas de course ni de saut avant la phase Renforcer', docAuthor),
    ev(DEMO_IDS.karim, ago(12, 16), 'injury_added', 'Blessure au genou gauche', docAuthor, 'Entorse LCM, sévérité modérée'),
    ev(DEMO_IDS.karim, ago(12, 11), 'note', 'Torsion du genou en close-combat', karimA),

    ev(DEMO_IDS.thomas, ago(6, 14), 'checkup', 'Check-up annuel effectué', docAuthor),
    ev(DEMO_IDS.thomas, ago(20, 9), 'badge', 'Badge « 100 km de marche lestée »', { role: 'system' }),
  );
  // le seed n'invente pas d'événement futur
  s.events = s.events.filter((e) => new Date(e.at).getTime() <= now.getTime());

  // ── Calendrier ──
  const cal = (operatorId: string, kind: CalendarItem['kind'], title: string, day: number, h: number, durMin: number, addedBy: CalendarItem['addedBy'], location?: string, createdAt = ago(30)): CalendarItem => ({
    id: `cal_${hashString(operatorId + title + day)}`,
    operatorId,
    kind,
    title,
    start: atTime(addDays(today, day), h).toISOString(),
    end: atTime(addDays(today, day), h, durMin).toISOString(),
    location,
    addedBy,
    synced: true,
    createdAt,
  });
  for (const op of [DEMO_IDS.lucas, DEMO_IDS.karim, DEMO_IDS.thomas]) {
    for (let d = -6; d <= 20; d++) {
      const dow = new Date(`${addDays(today, d)}T12:00:00`).getDay();
      if (op === DEMO_IDS.karim) continue;
      const week = op === DEMO_IDS.lucas ? WEEK_LUCAS : WEEK_THOMAS;
      for (const a of week[dow]) s.calendar.push(cal(op, 'training', a.label, d, a.startHour, a.durationMin, { role: 'system' }, 'Camp'));
    }
  }
  s.calendar.push(
    cal(DEMO_IDS.lucas, 'staff', 'Séance staff · préparation test', 1, 14, 45, docAuthor, 'Salle performance', ago(1, 10)),
    cal(DEMO_IDS.lucas, 'checkup', 'Check-up', 6, 9, 30, docAuthor, 'Espace santé'),
    cal(DEMO_IDS.karim, 'checkup', 'Check-up genou', 2, 10, 30, docAuthor, 'Espace santé', ago(1, 9.3)),
    cal(DEMO_IDS.karim, 'staff', 'Séance staff · kiné', 5, 15, 45, docAuthor, 'Salle performance', ago(1, 9.4)),
    cal(DEMO_IDS.thomas, 'checkup', 'Check-up', 1, 11, 30, docAuthor, 'Espace santé'),
  );

  // ── Journal d'accès du médecin (consultable par l'opérateur) ──
  s.accessLog.push(
    { id: 'log1', operatorId: DEMO_IDS.karim, actorId: DEMO_IDS.doc, actorRole: 'doc', action: 'Consultation du suivi', at: ago(1, 9.2) },
    { id: 'log2', operatorId: DEMO_IDS.karim, actorId: DEMO_IDS.doc, actorRole: 'doc', action: 'Modification du Plan de retour', at: ago(7, 8) },
    { id: 'log3', operatorId: DEMO_IDS.lucas, actorId: DEMO_IDS.doc, actorRole: 'doc', action: 'Consultation du suivi', at: ago(2, 17.8) },
  );

  // ── Historique des pesées (30 jours) ──
  const seedWeights: Array<[string, Array<[number, number, number?]>]> = [
    [DEMO_IDS.lucas, [[28, 79.4, 13.4], [21, 79.1, 13.2], [14, 79.3, 13.2], [7, 79.0, 13.1], [1, 79.0, 13.0]]],
    [DEMO_IDS.karim, [[28, 83.2], [18, 83.6], [8, 84.0], [2, 84.0]]],
    [DEMO_IDS.thomas, [[28, 88.2, 18.2], [21, 87.5, 17.8], [14, 86.9, 17.4], [7, 86.4, 17.1], [2, 86.0, 17.0]]],
  ];
  for (const [opId, pts] of seedWeights) {
    for (const [daysAgo, weightKg, bodyFatPct] of pts) {
      const date = addDays(today, -daysAgo);
      s.weights.push({ id: `wt_${opId}_${daysAgo}`, operatorId: opId, date, at: atTime(date, 7, 15).toISOString(), weightKg, bodyFatPct });
    }
  }

  // ── Dernières visites (démo des nouveautés : ce que le staff a ajouté depuis apparaît « Nouveau ») ──
  s.seen = {
    [DEMO_IDS.lucas]: { home: ago(3), recup: ago(3), agenda: ago(3), profile: ago(3) },
    [DEMO_IDS.karim]: { home: ago(9), recup: ago(8), agenda: ago(3), profile: ago(3) },
    [DEMO_IDS.thomas]: { home: ago(30), recup: ago(30), agenda: ago(30), profile: ago(30) },
  };

  // ── Référentiel capteurs ──
  s.normalization = {
    referenceModel: 'Garmin Forerunner 965',
    models: [
      { model: 'Garmin Instinct 2X', provider: 'garmin', factors: { sleepMin: { scale: 1.25, offset: 0 } }, source: 'manual', updatedAt: ago(30) },
    ],
  };
  // Facteurs des autres modèles appris sur la cohorte (paires « même nuit » avec la référence)
  s.normalization.models.push(...learnModels(s, now));

  s.generatedAt = now.toISOString();
  return s;
}

export const injuryDateFor = (today: ISODate) => addDays(today, -12);

function setTemp(s: DataStore, opId: string, date: ISODate, temp: number) {
  const d = s.dailies.find((x) => x.operatorId === opId && x.date === date);
  if (d) d.ambientTempC = temp;
}

function setWakeFeeling(s: DataStore, opId: string, date: ISODate, mood: 1 | 2 | 3 | 4 | 5) {
  const sl = s.sleeps.find((x) => x.operatorId === opId && x.date === date && !x.nap);
  if (sl) sl.wakeFeeling = mood;
}

export type { Activity, CheckIn };
