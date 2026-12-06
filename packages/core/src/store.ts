import { providers } from './providers';
import type { NormalizedBatch } from './providers/types';
import type {
  AccessLogEntry,
  AuditEntry,
  Activity,
  Alert,
  CalendarItem,
  CalibrationProfile,
  NormalizationConfig,
  SeenArea,
  CheckIn,
  Consent,
  DailyMetrics,
  Device,
  Exercise,
  ExerciseCompletion,
  GlucoseTrace,
  HydrationLog,
  Injury,
  Meal,
  OperatorProfile,
  ReturnPlan,
  SleepSession,
  TimelineEvent,
  User,
  WeightEntry,
} from './types';

export interface DataStore {
  version: number;
  generatedAt: string;
  users: User[];
  profiles: OperatorProfile[];
  consents: Consent[];
  devices: Device[];
  calibrations: CalibrationProfile[];
  /** Référentiel capteurs de l'organisation (modèle de référence + facteurs par modèle). */
  normalization: NormalizationConfig;
  sleeps: SleepSession[];
  dailies: DailyMetrics[];
  activities: Activity[];
  glucose: GlucoseTrace[];
  meals: Meal[];
  hydration: HydrationLog[];
  checkins: CheckIn[];
  injuries: Injury[];
  plans: ReturnPlan[];
  exercises: Exercise[];
  completions: ExerciseCompletion[];
  events: TimelineEvent[];
  calendar: CalendarItem[];
  alerts: Alert[];
  accessLog: AccessLogEntry[];
  audit: AuditEntry[];
  /** Historique des pesées (poids et masse grasse). */
  weights: WeightEntry[];
  /** Dernière consultation de chaque rubrique, par utilisateur (nouveautés). */
  seen: Record<string, Partial<Record<SeenArea, string>>>;
  /** Dernière consultation d'un opérateur par un médecin : docId → operatorId → ISO timestamp. */
  docSeen: Record<string, Record<string, string>>;
}

/** À incrémenter à chaque changement de structure : les données locales d'une version antérieure sont alors régénérées. */
export const STORE_VERSION = 6;

/** Vérifie qu'un store chargé (navigateur, fichier) a bien la structure attendue. */
export function isCompatibleStore(s: unknown): s is DataStore {
  const x = s as DataStore | null;
  return (
    !!x &&
    x.version === STORE_VERSION &&
    !!x.seen &&
    !!x.docSeen &&
    Array.isArray(x.weights) &&
    Array.isArray(x.profiles) &&
    x.profiles.every((p) => p && typeof p === 'object' && 'personal' in p && 'goal' in p)
  );
}

export const emptyStore = (): DataStore => ({
  version: STORE_VERSION,
  generatedAt: new Date().toISOString(),
  users: [],
  profiles: [],
  consents: [],
  devices: [],
  calibrations: [],
  normalization: { referenceModel: 'Garmin Forerunner 965', models: [] },
  sleeps: [],
  dailies: [],
  activities: [],
  glucose: [],
  meals: [],
  hydration: [],
  checkins: [],
  injuries: [],
  plans: [],
  exercises: [],
  completions: [],
  events: [],
  calendar: [],
  alerts: [],
  accessLog: [],
  audit: [],
  weights: [],
  seen: {},
  docSeen: {},
});

/** Fusionne deux objets en préservant les champs déjà renseignés lorsque le nouveau lot ne les fournit pas. */
function mergeDefined<T extends object>(prev: T, next: Partial<T>): T {
  const out = { ...prev } as Record<string, unknown>;
  for (const [k, v] of Object.entries(next)) {
    if (v !== undefined) out[k] = v;
  }
  return out as T;
}

const upsert = <T extends object>(arr: T[], item: T, key: (x: T) => string, merge?: (prev: T, next: T) => T) => {
  const k = key(item);
  const i = arr.findIndex((x) => key(x) === k);
  if (i >= 0) arr[i] = merge ? merge(arr[i], item) : item;
  else arr.push(item);
};

const sleepKey = (x: { operatorId: string; date: string; nap?: boolean; deviceId?: string; provider: string }) =>
  `${x.operatorId}|${x.date}|${x.nap ? 'nap' : 'night'}|${x.deviceId ?? x.provider}`;
const dailyKey = (x: { operatorId: string; date: string; deviceId?: string; provider: string }) =>
  `${x.operatorId}|${x.date}|${x.deviceId ?? x.provider}`;

/** Fusionne un lot normalisé dans le store (idempotent et non destructif : les webhooks séparés se complètent). */
export function mergeBatch(store: DataStore, batch: NormalizedBatch) {
  // Une entrée par capteur : plusieurs appareils peuvent couvrir la même nuit / le même jour,
  // l'arbitrage (sources.ts) choisit ensuite la meilleure source par catégorie de données.
  batch.sleeps.forEach((s) =>
    upsert(store.sleeps, s, sleepKey, (prev, next) => {
      // Ne jamais écraser les horaires/phases si la nuit a été corrigée manuellement, mais enrichir VFC / FC repos
      if (prev.edited) return { ...prev, avgHrv: next.avgHrv ?? prev.avgHrv, restingHr: next.restingHr ?? prev.restingHr };
      const merged = mergeDefined(prev, next);
      if (next.totals.deep + next.totals.rem > 0 && next.stagesUnknown === undefined) merged.stagesUnknown = undefined;
      return merged;
    }),
  );
  batch.dailies.forEach((d) =>
    upsert(store.dailies, d, dailyKey, (prev, next) => mergeDefined(prev, next)),
  );
  batch.activities.forEach((a) =>
    upsert(store.activities, a, (x) => x.id, (prev, next) => (prev.edited ? prev : mergeDefined(prev, next))),
  );
  batch.glucose.forEach((g) => upsert(store.glucose, g, (x) => `${x.operatorId}|${x.date}`));

  // Patchs partiels (ex. webhook Garmin `hrv` ou `stressDetails` arrivé séparément de `sleeps` ou `dailies`)
  for (const p of batch.sleepPatches ?? []) {
    const k = sleepKey({ ...p, nap: false });
    const existing = store.sleeps.find((x) => sleepKey(x) === k);
    if (existing) {
      if (p.avgHrv !== undefined) existing.avgHrv = p.avgHrv;
      if (p.restingHr !== undefined) existing.restingHr = p.restingHr;
    } else {
      // Enregistre un support minimal de VFC/FC repos si le webhook `sleeps` arrive plus tard
      const at = `${p.date}T06:00:00.000Z`;
      store.sleeps.push({
        id: `slp_patch_${p.deviceId ?? p.provider}_${p.date}`,
        operatorId: p.operatorId,
        date: p.date,
        start: at,
        end: at,
        segments: [],
        totals: { deep: 0, light: 0, rem: 0, awake: 0 },
        stagesUnknown: true,
        avgHrv: p.avgHrv,
        restingHr: p.restingHr,
        origin: 'auto',
        provider: p.provider,
        deviceId: p.deviceId,
      });
    }
  }
  for (const p of batch.dailyPatches ?? []) {
    const k = dailyKey(p);
    const existing = store.dailies.find((x) => dailyKey(x) === k);
    if (existing) {
      if (p.bodyBatteryHigh !== undefined) existing.bodyBatteryHigh = p.bodyBatteryHigh;
      if (p.bodyBatteryLow !== undefined) existing.bodyBatteryLow = p.bodyBatteryLow;
    } else {
      store.dailies.push({
        operatorId: p.operatorId,
        date: p.date,
        bodyBatteryHigh: p.bodyBatteryHigh,
        bodyBatteryLow: p.bodyBatteryLow,
        provider: p.provider,
        deviceId: p.deviceId,
        origin: 'auto',
      });
    }
  }
}

/**
 * Point d'entrée unique de l'ingestion : payload natif → adaptateur → store.
 * Utilisé par le worker de webhooks de l'API et par le générateur de démo.
 */
export function ingest(store: DataStore, deviceId: string, payloadType: string, payload: unknown, now = new Date()) {
  const device = store.devices.find((d) => d.id === deviceId);
  if (!device) throw new Error(`Appareil inconnu : ${deviceId}`);
  const adapter = providers[device.provider];
  if (!adapter) throw new Error(`Aucun adaptateur pour ${device.provider}`);
  const raw = adapter.normalize(payloadType, payload, { operatorId: device.operatorId, device });
  // Les valeurs sont stockées BRUTES : la conversion au modèle de référence se fait à la lecture
  const batch = raw;
  mergeBatch(store, batch);
  device.lastSyncAt = now.toISOString();
  return batch;
}

export const findUser = (s: DataStore, id: string) => s.users.find((u) => u.id === id);
export const findProfile = (s: DataStore, id: string) => s.profiles.find((p) => p.userId === id);
