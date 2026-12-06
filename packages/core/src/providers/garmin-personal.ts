/**
 * Garmin Connect « Personal API » : la clé personnelle d'un opérateur (GCDC_…), générée dans
 * Garmin Connect → Paramètres → Personal API Key. Lecture seule, pour son propre compte.
 *
 *  - Échange : POST {base}/personalapitoken-service/personal-api/personal-api-key/token
 *    avec `Authorization: ApiKey <clé>` → corps = jeton JWT brut (valable 24 h).
 *  - Données : GET {base}/… avec `Authorization: Bearer <jeton>`.
 *  - Côté SERVEUR uniquement : la clé est un secret, et Garmin refuse les appels navigateur (CORS).
 *    En production la clé de chaque opérateur est stockée chiffrée dans la base interne.
 *
 * `fetchGarminPersonal` (api/_lib/garmin-personal-client.ts, côté serveur) renvoie un `GarminPersonalPayload` (réponses brutes regroupées) ;
 * `normalizeGarminPersonal` le convertit au format interne — appelé par l'adaptateur Garmin
 * avec le type de payload `personal_api`.
 */
import type { Activity, ActivityDetails, ActivityStats, DailyMetrics, SleepSegment, SleepSession } from '../types';
import { trimp } from '../scoring/common';
import { round, toISODate } from '../util';
import { emptyBatch, type NormalizedBatch, type ProviderContext } from './types';


// ── Formats natifs (sous-ensemble des champs utilisés) ──

export interface GpDailySummary {
  calendarDate: string;
  movement?: { steps?: { value?: number | null } };
  calories?: { burnedActive?: number | null; burnedResting?: number | null };
  heartRate?: { restingValue?: number | null; minValue?: number | null; maxValue?: number | null };
  intensityMinutes?: { moderate?: number | null; vigorous?: number | null };
  stress?: { avgLevel?: number | null };
  bodyBattery?: { minValue?: number | null; maxValue?: number | null };
}

export interface GpSleep {
  calendarDate?: string | null;
  sleepStartTimestampGMT?: number | null;
  sleepEndTimestampGMT?: number | null;
  deepSleepSeconds?: number | null;
  lightSleepSeconds?: number | null;
  remSleepSeconds?: number | null;
  awakeSleepSeconds?: number | null;
  sleepTimeSeconds?: number | null;
  averageRespiration?: number | null;
  restingHeartRate?: number | null;
}

export interface GpHrv {
  calendarDate: string;
  lastNightAvg?: number | null;
}

export interface GpActivity {
  activityId: number;
  activityName?: string | null;
  startTimeGMT?: string | null;
  endTimeGMT?: string | null;
  activityType?: { typeKey?: string | null };
  duration?: number | null;
  movingDuration?: number | null;
  averageHR?: number | null;
  maxHR?: number | null;
  calories?: number | null;
  distance?: number | null;
  averageSpeed?: number | null;
  maxSpeed?: number | null;
  elevationGain?: number | null;
  elevationLoss?: number | null;
  minElevation?: number | null;
  maxElevation?: number | null;
  averageRunningCadenceInStepsPerMinute?: number | null;
  maxRunningCadenceInStepsPerMinute?: number | null;
  averageBikingCadenceInRevPerMinute?: number | null;
  avgStrideLength?: number | null;
  steps?: number | null;
  locationName?: string | null;
  lapCount?: number | null;
  waterEstimated?: number | null;
  moderateIntensityMinutes?: number | null;
  vigorousIntensityMinutes?: number | null;
  fastestSplit_1000?: number | null;
  fastestSplit_1609?: number | null;
  hrTimeInZone_1?: number | null;
  hrTimeInZone_2?: number | null;
  hrTimeInZone_3?: number | null;
  hrTimeInZone_4?: number | null;
  hrTimeInZone_5?: number | null;
  pr?: boolean | null;
  hasPolyline?: boolean | null;
}

export interface GarminPersonalPayload {
  from: string;
  to: string;
  dailies: GpDailySummary[];
  sleeps: GpSleep[];
  hrv: GpHrv[];
  activities: GpActivity[];
}


const ACTIVITY_MAP: Array<[RegExp, Activity['type']]> = [
  [/run|treadmill|track/, 'run'],
  [/strength|hiit|fitness_equipment|cardio/, 'strength'],
  [/cycl|bik|spin/, 'bike'],
  [/swim/, 'swim'],
  [/hik|walk/, 'hike'],
  [/yoga|pilates|mobility|stretch|breath/, 'mobility'],
  [/box|martial|mma|combat/, 'combat'],
];
const activityType = (key = ''): Activity['type'] => ACTIVITY_MAP.find(([re]) => re.test(key))?.[1] ?? 'other';

const num = (x: number | null | undefined) => (typeof x === 'number' && Number.isFinite(x) ? x : undefined);
/** « 2026-11-29 19:04:57 » (GMT) → ISO. */
const gmt = (s: string) => new Date(`${s.replace(' ', 'T')}Z`).toISOString();

/**
 * Sans hypnogramme détaillé, les phases sont posées en cycles de ~90 min proportionnels aux totaux,
 * pour que le graphe de nuit reste lisible ; les totaux, eux, sont exactement ceux de Garmin.
 */
function approxSegments(startMs: number, endMs: number, t: Record<'deep' | 'light' | 'rem' | 'awake', number>): SleepSegment[] {
  const total = t.deep + t.light + t.rem + t.awake;
  if (total <= 0 || endMs <= startMs) return [];
  const cycles = Math.max(1, Math.round((endMs - startMs) / 5_400_000));
  const k = (endMs - startMs) / (total * 60_000);
  const out: SleepSegment[] = [];
  let at = startMs;
  const push = (stage: SleepSegment['stage'], min: number) => {
    if (min <= 0) return;
    const end = at + min * 60_000 * k;
    out.push({ stage, start: new Date(at).toISOString(), end: new Date(end).toISOString() });
    at = end;
  };
  for (let c = 0; c < cycles; c++) {
    // Sommeil profond surtout en début de nuit, paradoxal surtout en fin de nuit
    const w = (cycles - c) / ((cycles * (cycles + 1)) / 2);
    const r = (c + 1) / ((cycles * (cycles + 1)) / 2);
    push('light', (t.light / cycles) * 0.5);
    push('deep', t.deep * w);
    push('light', (t.light / cycles) * 0.5);
    push('rem', t.rem * r);
    push('awake', t.awake / cycles);
  }
  out[out.length - 1].end = new Date(endMs).toISOString();
  return out;
}

export function normalizeGarminPersonal(p: GarminPersonalPayload, { operatorId, device }: ProviderContext): NormalizedBatch {
  const out = emptyBatch();
  if (!p || typeof p !== 'object') return out;
  p = { ...p, dailies: Array.isArray(p.dailies) ? p.dailies : [], sleeps: Array.isArray(p.sleeps) ? p.sleeps : [], hrv: Array.isArray(p.hrv) ? p.hrv : [], activities: Array.isArray(p.activities) ? p.activities : [] };
  const hrvByDate = new Map(p.hrv.filter((h) => num(h.lastNightAvg)).map((h) => [h.calendarDate, h.lastNightAvg!]));
  const rhrByDate = new Map(p.dailies.filter((d) => num(d.heartRate?.restingValue)).map((d) => [d.calendarDate, d.heartRate!.restingValue!]));
  const sleepDates = new Set<string>();

  for (const d of p.dailies) {
    const steps = num(d.movement?.steps?.value);
    const activeKcal = num(d.calories?.burnedActive);
    const restingHr = num(d.heartRate?.restingValue);
    // Journée sans montre portée : rien à enregistrer
    if (steps === undefined && activeKcal === undefined && restingHr === undefined) continue;
    const stress = num(d.stress?.avgLevel);
    const mod = num(d.intensityMinutes?.moderate) ?? 0;
    const vig = num(d.intensityMinutes?.vigorous) ?? 0;
    const daily: DailyMetrics = {
      operatorId,
      date: d.calendarDate,
      steps,
      activeKcal,
      restingHr,
      avgStress: stress !== undefined && stress >= 0 ? stress : undefined,
      bodyBatteryHigh: num(d.bodyBattery?.maxValue),
      bodyBatteryLow: num(d.bodyBattery?.minValue),
      intensityMinutes: mod + 2 * vig,
      provider: 'garmin',
      deviceId: device.id,
      origin: 'auto',
    };
    out.dailies.push(daily);
  }

  for (const s of p.sleeps) {
    const start = num(s.sleepStartTimestampGMT);
    const end = num(s.sleepEndTimestampGMT);
    if (!s.calendarDate || start === undefined || end === undefined || !num(s.sleepTimeSeconds)) continue;
    sleepDates.add(s.calendarDate);
    const totals = {
      deep: round((s.deepSleepSeconds ?? 0) / 60),
      light: round((s.lightSleepSeconds ?? 0) / 60),
      rem: round((s.remSleepSeconds ?? 0) / 60),
      awake: round((s.awakeSleepSeconds ?? 0) / 60),
    };
    const session: SleepSession = {
      id: `slp_gp_${device.id}_${s.calendarDate}`,
      operatorId,
      date: s.calendarDate,
      start: new Date(start).toISOString(),
      end: new Date(end).toISOString(),
      segments: approxSegments(start, end, totals),
      totals,
      avgHrv: hrvByDate.get(s.calendarDate),
      restingHr: num(s.restingHeartRate) ?? rhrByDate.get(s.calendarDate),
      origin: 'auto',
      provider: 'garmin',
      deviceId: device.id,
      // Montre sans phases (pas de profond/paradoxal mesuré) : la composante « phases » est inconnue
      stagesUnknown: totals.deep + totals.rem === 0 ? true : undefined,
    };
    out.sleeps.push(session);
  }
  for (const [date, avgHrv] of hrvByDate) {
    if (!sleepDates.has(date)) out.sleepPatches!.push({ operatorId, date, provider: 'garmin', deviceId: device.id, avgHrv });
  }

  for (const a of p.activities) {
    if (!a.startTimeGMT || !num(a.duration)) continue;
    const start = gmt(a.startTimeGMT);
    const durationMin = round(a.duration! / 60);
    const avgHr = num(a.averageHR);
    out.activities.push({
      id: `act_gp_${a.activityId}`,
      operatorId,
      date: toISODate(new Date(start)),
      start,
      durationMin,
      type: activityType(a.activityType?.typeKey ?? ''),
      label: a.activityName?.trim() || 'Séance',
      avgHr: avgHr !== undefined ? Math.round(avgHr) : undefined,
      kcal: num(a.calories) !== undefined ? Math.round(a.calories!) : undefined,
      load: avgHr !== undefined ? trimp(durationMin, avgHr) : round(durationMin / 2),
      provider: 'garmin',
      origin: 'auto',
      stats: garminPersonalStats(a),
    });
  }
  return out;
}

/** Toutes les mesures d'une séance Garmin Connect (on garde ce qui est présent, rien n'est inventé). */
export function garminPersonalStats(a: GpActivity): ActivityStats {
  const r1 = (x: number | null | undefined, k = 1) => (num(x) === undefined ? undefined : Math.round(x! * k) / k);
  const zones = [a.hrTimeInZone_1, a.hrTimeInZone_2, a.hrTimeInZone_3, a.hrTimeInZone_4, a.hrTimeInZone_5];
  const st: ActivityStats = {
    externalId: String(a.activityId),
    end: a.endTimeGMT ? gmt(a.endTimeGMT) : undefined,
    location: a.locationName?.trim() || undefined,
    distanceM: r1(a.distance),
    movingMin: num(a.movingDuration) !== undefined ? r1(a.movingDuration! / 60, 10) : undefined,
    avgSpeedMs: r1(a.averageSpeed, 1000),
    maxSpeedMs: r1(a.maxSpeed, 1000),
    maxHr: r1(a.maxHR),
    elevGainM: r1(a.elevationGain),
    elevLossM: r1(a.elevationLoss),
    minElevM: r1(a.minElevation),
    maxElevM: r1(a.maxElevation),
    avgCadence: r1(a.averageRunningCadenceInStepsPerMinute ?? a.averageBikingCadenceInRevPerMinute),
    maxCadence: r1(a.maxRunningCadenceInStepsPerMinute),
    strideCm: r1(a.avgStrideLength),
    steps: r1(a.steps),
    hrZonesMin: zones.some((z) => num(z) !== undefined) ? (zones.map((z) => Math.round(((z ?? 0) / 60) * 10) / 10) as ActivityStats['hrZonesMin']) : undefined,
    fastest1kSec: r1(a.fastestSplit_1000),
    fastestMileSec: r1(a.fastestSplit_1609),
    laps: r1(a.lapCount),
    waterMl: r1(a.waterEstimated),
    intensityMin: num(a.moderateIntensityMinutes) !== undefined || num(a.vigorousIntensityMinutes) !== undefined ? { moderate: a.moderateIntensityMinutes ?? 0, vigorous: a.vigorousIntensityMinutes ?? 0 } : undefined,
    pr: a.pr === true ? true : undefined,
    hasDetails: true,
  };
  for (const k of Object.keys(st) as Array<keyof ActivityStats>) if (st[k] === undefined) delete st[k];
  return st;
}


// ── Courbes et tracé d'une séance (GET /activity-service/activity/{id}/details), chargés à la demande ──

export interface GpActivityDetailsRaw {
  metricDescriptors?: Array<{ metricsIndex: number; key: string }>;
  activityDetailMetrics?: Array<{ metrics: Array<number | null> }>;
  geoPolylineDTO?: { polyline?: Array<{ lat: number; lon: number }> } | null;
}

/** Convertit la réponse Garmin en courbes alignées sur la distance + temps par kilomètre. */
export function parseGarminActivityDetails(raw: GpActivityDetailsRaw): ActivityDetails {
  const idx = new Map((raw.metricDescriptors ?? []).map((m) => [m.key, m.metricsIndex]));
  const get = (row: Array<number | null>, key: string) => {
    const i = idx.get(key);
    const v = i === undefined ? undefined : row[i];
    return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
  };
  const rows = (raw.activityDetailMetrics ?? []).map((r) => r.metrics ?? []);
  const t0 = rows.length ? get(rows[0], 'directTimestamp') : undefined;
  const points: ActivityDetails['points'] = [];
  for (const r of rows) {
    const dist = get(r, 'sumDistance');
    const ts = get(r, 'directTimestamp');
    const dur = get(r, 'sumDuration') ?? get(r, 'sumElapsedDuration') ?? (ts !== undefined && t0 !== undefined ? (ts - t0) / 1000 : undefined);
    if (dist === undefined || dur === undefined) continue;
    const speed = get(r, 'directSpeed');
    const cad = get(r, 'directDoubleCadence') ?? get(r, 'directRunCadence');
    points.push({
      km: Math.round(dist) / 1000,
      min: Math.round((dur / 60) * 100) / 100,
      hr: get(r, 'directHeartRate'),
      // Allure : seulement en mouvement (> 1 m/s), sinon le graphe exploserait à l'arrêt
      pace: speed !== undefined && speed > 1 ? Math.round(1000 / speed) : undefined,
      cadence: cad ? Math.round(cad) : undefined,
      elev: get(r, 'directElevation') ?? get(r, 'directCorrectedElevation'),
    });
  }
  points.sort((a, b) => a.min - b.min);

  // Temps par kilomètre (interpolé entre deux points)
  const splits: ActivityDetails['splits'] = [];
  const timeAt = (m: number) => {
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1];
      const b = points[i];
      if (b.km * 1000 >= m) return a.min * 60 + ((m - a.km * 1000) / Math.max(1, b.km * 1000 - a.km * 1000)) * (b.min - a.min) * 60;
    }
    return undefined;
  };
  const total = points.at(-1)?.km ?? 0;
  for (let k = 1; k <= Math.ceil(total); k++) {
    const startM = (k - 1) * 1000;
    const endM = Math.min(k * 1000, total * 1000);
    const distM = endM - startM;
    if (distM < 100) break;
    const t1 = timeAt(startM) ?? 0;
    const t2 = timeAt(endM) ?? (points.at(-1)!.min * 60);
    const inSplit = points.filter((p) => p.km * 1000 >= startM && p.km * 1000 <= endM);
    const hrs = inSplit.map((p) => p.hr).filter((x): x is number => x !== undefined);
    // Variation d'altitude sur le kilomètre (arrivée − départ) : exacte, contrairement à un cumul de montées bruité
    const elevs = inSplit.map((p) => p.elev).filter((x): x is number => x !== undefined);
    const delta = elevs.length > 1 ? Math.round(elevs.at(-1)! - elevs[0]) : undefined;
    const sec = Math.round(t2 - t1);
    splits.push({ km: k, distM: Math.round(distM), sec, paceSec: Math.round(sec / (distM / 1000)), hr: hrs.length ? Math.round(hrs.reduce((a, b) => a + b, 0) / hrs.length) : undefined, elevDeltaM: delta });
  }

  const route = (raw.geoPolylineDTO?.polyline ?? []).filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon)).map((p) => [p.lat, p.lon] as [number, number]);
  return { points, route, splits };
}
