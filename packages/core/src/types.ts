/**
 * Modèle de données interne unique.
 * Toutes les sources (Garmin, Polar, Apple Santé, Health Connect, Suunto, capteurs de glycémie)
 * sont converties vers ces types par les adaptateurs de `providers/`.
 */

export type ISODate = string; // "2026-12-01"
export type ISODateTime = string; // "2026-12-01T07:12:00.000Z"

// ───────────────────────── Rôles & utilisateurs ─────────────────────────

/** `chief` est prévu pour la v2 : tendances agrégées/anonymisées uniquement. */
export type Role = 'operator' | 'doc' | 'chief';

export interface User {
  id: string;
  role: Role;
  firstName: string;
  lastName: string;
  callsign?: string;
  teamId: string;
  avatarHue?: number;
}

/** Origine d'une donnée, affichée par une petite icône partout dans l'app. */
export type DataOrigin = 'auto' | 'estimated' | 'manual';

/** Qui a saisi une donnée manuelle. */
export type Author = { role: 'operator' | 'doc'; userId: string };

export type ProviderId =
  | 'garmin'
  | 'polar'
  | 'apple_health'
  | 'health_connect'
  | 'suunto'
  | 'whoop'
  | 'oura'
  | 'freestyle_libre'
  | 'dexcom'
  | 'manual'
  | 'ai_vision';

/** watch = montre · ring = bague · band = bracelet sans écran (Whoop) · phone = téléphone · cgm = capteur glycémie. */
export type DeviceKind = 'watch' | 'ring' | 'band' | 'phone' | 'cgm';

/** Catégories de données arbitrées entre capteurs quand l'opérateur en porte plusieurs. */
export type SourceCategory = 'sleep' | 'heart' | 'activity' | 'workouts';
/** Source choisie par catégorie : « auto » (règles de priorité) ou l'identifiant d'un appareil. */
export type SourcePrefs = Record<SourceCategory, 'auto' | string>;

export interface Device {
  id: string;
  operatorId: string;
  provider: ProviderId;
  kind: DeviceKind;
  model: string;
  pairedAt: ISODateTime;
  /** Fin de la période d'étude de 7 jours (ligne de base + normalisation inter-appareils). */
  calibrationEndsAt: ISODateTime;
  lastSyncAt: ISODateTime | null;
  active: boolean;
  /**
   * Connexion réelle. Absent = connexion simulée (démo).
   *  - garmin_personal : clé personnelle Garmin Connect, synchro tirée par le serveur ;
   *  - garmin_health : accès entreprise (Health API), Garmin envoie les données au serveur (webhooks).
   */
  link?: 'garmin_personal' | 'garmin_health';
  /** Identifiant du compte chez le fournisseur (ex. API User ID Garmin). Pas un secret. */
  externalId?: string;
}

/** Coefficients de normalisation appris pendant la calibration (appareil → référentiel interne). */
/** Mesures converties vers le modèle de référence. */
export type NormMetric = 'sleepMin' | 'deepMin' | 'remMin' | 'awakeMin' | 'hrv' | 'restingHr' | 'steps' | 'activeKcal' | 'energy';

/** valeur_référence = valeur_appareil × scale + offset. Ex. modèle qui sous-estime le sommeil de 20 % → scale 1,25. */
export interface Factor {
  scale: number;
  offset: number;
}

/** Facteurs d'un modèle d'appareil vers le modèle de référence (table de l'organisation). */
export interface ModelFactors {
  model: string; // ex. « Garmin Instinct 2X »
  provider: ProviderId;
  factors: Partial<Record<NormMetric, Factor>>;
  /** reference = le modèle de référence lui-même · manual = saisi (étude interne, constructeur) · learned = calculé sur les données · default = a priori par marque. */
  source: 'reference' | 'manual' | 'learned' | 'default';
  pairs?: number;
  updatedAt?: ISODateTime;
}

export interface NormalizationConfig {
  /** Modèle de référence : toutes les valeurs sont exprimées comme s'il les avait mesurées. */
  referenceModel: string;
  models: ModelFactors[];
}

/** Facteurs personnels d'un appareil pour un opérateur (appris pendant la calibration de 7 jours). */
export interface CalibrationProfile {
  deviceId: string;
  factors: Partial<Record<NormMetric, Factor>>;
  /** overlap = nuits/jours portés en même temps qu'un autre capteur · baseline = comparaison à la ligne de base d'avant. */
  method: 'overlap' | 'baseline';
  pairs: number;
  learnedAt: ISODateTime;
}

// ───────────────────────── Profil opérateur ─────────────────────────

export type WidgetId =
  | 'scores'
  | 'checkin'
  | 'glucose'
  | 'sleep'
  | 'protein'
  | 'intake'
  | 'events'
  | 'calendar';

export interface WidgetPref {
  id: WidgetId;
  visible: boolean;
}

export type Sex = 'M' | 'F';
/** Activité hors entraînement (métier, déplacements) : sert au calcul de la dépense de base. */
export type ActivityLevel = 'sedentary' | 'light' | 'active' | 'very_active';
export type Diet = 'omnivore' | 'vegetarien' | 'vegan' | 'sans_porc' | 'halal';

/** Informations personnelles saisies dans « Mon compte » (toutes modifiables). */
export interface PersonalInfo {
  sex: Sex;
  birthDate: ISODate;
  heightCm: number;
  weightKg: number;
  /** Masse grasse en %, facultative (balance, pli cutané). Si connue : formule de Katch-McArdle. */
  bodyFatPct?: number;
  activityLevel: ActivityLevel;
  /** Séances d'entraînement visées par semaine. */
  sessionsPerWeek: number;
  /** Besoin de sommeil choisi par l'opérateur (min). Absent → calculé selon l'âge et la charge. */
  sleepNeedMin?: number;
  diet: Diet;
}

export type GoalType = 'maintien' | 'prise_de_masse' | 'seche' | 'recomposition' | 'endurance' | 'reprise';
export type GoalPace = 'douce' | 'standard' | 'rapide';

export interface Goal {
  type: GoalType;
  pace: GoalPace;
  targetWeightKg?: number;
  since: ISODate;
}

/** Objectifs quotidiens, toujours calculés à partir du profil, de l'objectif et de l'activité réelle. */
export interface Targets {
  proteinG: number;
  carbsG: number;
  fatG: number;
  kcal: number;
  sleepMin: number;
  steps: number;
  sessionsPerWeek: number;
  /** Base d'hydratation hors effort (mL). */
  waterBaseMl: number;
}

export interface OperatorProfile {
  userId: string;
  docId: string;
  personal: PersonalInfo;
  goal: Goal;
  /** Boissons rapides, personnalisables (nom, contenance, électrolytes). */
  drinks: DrinkPreset[];
  layout: WidgetPref[];
  notifications: { enabled: boolean; maxPerDay: number };
  onboardedAt: ISODateTime | null;
  /** Arbitrage des sources entre capteurs (absent = tout en automatique). */
  sources?: SourcePrefs;
  /** Fuseau horaire IANA de l'opérateur (ex. « Europe/Paris ») pour les calculs de journée et rappels côté serveur. */
  timeZone?: string;
}

export interface WeightEntry {
  id: string;
  operatorId: string;
  date: ISODate;
  at: ISODateTime;
  weightKg: number;
  bodyFatPct?: number;
}

export interface DrinkPreset {
  id: string;
  label: string; // ex. « Ma gourde »
  ml: number; // ex. 1000
  electrolytes: boolean;
  icon: 'bottle' | 'glass' | 'electrolytes' | 'cup';
}

/** Trace de correction : la valeur d'origine (montre / IA) est conservée pour l'audit. */
export interface EditInfo {
  by: Author;
  at: ISODateTime;
  original: Record<string, unknown>;
}

export type ConsentScope = 'sleep' | 'activity' | 'heart' | 'nutrition' | 'glucose' | 'pain' | 'injuries';

export interface Consent {
  operatorId: string;
  docId: string;
  scope: ConsentScope[];
  grantedAt: ISODateTime;
  revokedAt: ISODateTime | null;
  version: string;
}

// ───────────────────────── Mesures normalisées ─────────────────────────

export type SleepStage = 'awake' | 'rem' | 'light' | 'deep';

export interface SleepSegment {
  stage: SleepStage;
  start: ISODateTime;
  end: ISODateTime;
}

export interface SleepSession {
  id: string;
  operatorId: string;
  /** Date du réveil. */
  date: ISODate;
  start: ISODateTime;
  end: ISODateTime;
  segments: SleepSegment[];
  totals: Record<SleepStage, number>; // minutes
  avgHrv?: number; // ms (RMSSD nocturne, normalisée)
  restingHr?: number;
  origin: DataOrigin;
  provider: ProviderId;
  deviceId?: string;
  /** Ressenti du réveil, facultatif (1 = HS, 5 = au top). */
  wakeFeeling?: 1 | 2 | 3 | 4 | 5;
  nap?: boolean;
  /** Saisie manuelle sans détail des phases : la composante « phases » est alors inconnue. */
  stagesUnknown?: boolean;
  edited?: EditInfo;
  /** Présent quand la nuit a été convertie au modèle de référence (valeur brute conservée pour l'affichage). */
  normalization?: { rawAsleepMin: number; sleepScale: number };
}

export interface DailyMetrics {
  operatorId: string;
  date: ISODate;
  steps?: number;
  activeKcal?: number;
  restingHr?: number;
  avgStress?: number; // 0-100 (normalisé)
  bodyBatteryHigh?: number; // 0-100 "énergie"
  bodyBatteryLow?: number;
  /** Charge d'entraînement du jour (TRIMP normalisé). */
  trainingLoad?: number;
  intensityMinutes?: number;
  ambientTempC?: number;
  provider: ProviderId;
  deviceId?: string;
  origin: DataOrigin;
  edited?: EditInfo;
}

export interface Activity {
  id: string;
  operatorId: string;
  date: ISODate;
  start: ISODateTime;
  durationMin: number;
  type: 'run' | 'strength' | 'bike' | 'swim' | 'hike' | 'mobility' | 'combat' | 'other';
  label: string;
  avgHr?: number;
  kcal?: number;
  load: number;
  /** Effort ressenti 1-10 (saisie ou correction). */
  rpe?: number;
  provider: ProviderId;
  origin: DataOrigin;
  edited?: EditInfo;
  /** Tout ce que la montre a mesuré pendant la séance (quand le fournisseur le donne). */
  stats?: ActivityStats;
}

/** Mesures détaillées d'une séance (montre). Tous les champs sont facultatifs : chaque marque en donne plus ou moins. */
export interface ActivityStats {
  /** Identifiant de la séance chez le fournisseur (pour charger les courbes et le tracé à la demande). */
  externalId?: string;
  end?: ISODateTime;
  location?: string;
  distanceM?: number;
  movingMin?: number;
  avgSpeedMs?: number;
  maxSpeedMs?: number;
  maxHr?: number;
  elevGainM?: number;
  elevLossM?: number;
  minElevM?: number;
  maxElevM?: number;
  avgCadence?: number;
  maxCadence?: number;
  strideCm?: number;
  steps?: number;
  /** Minutes passées dans chaque zone cardiaque, de la zone 1 (très facile) à la zone 5 (maximale). */
  hrZonesMin?: [number, number, number, number, number];
  /** Meilleurs temps (secondes) sur 1 km et sur 1 mile. */
  fastest1kSec?: number;
  fastestMileSec?: number;
  laps?: number;
  /** Eau perdue estimée (mL). */
  waterMl?: number;
  intensityMin?: { moderate: number; vigorous: number };
  /** Record personnel battu pendant la séance. */
  pr?: boolean;
  /** Courbes et tracé disponibles à la demande. */
  hasDetails?: boolean;
}

/** Courbes d'une séance, chargées à la demande (non stockées : le tracé GPS est une donnée sensible). */
export interface ActivityDetails {
  /** Points le long de la séance : distance (km), temps (min), FC, allure (s/km), cadence, altitude (m). */
  points: Array<{ km: number; min: number; hr?: number; pace?: number; cadence?: number; elev?: number }>;
  /** Tracé (lat, lon), affiché sans fond de carte. */
  route: Array<[number, number]>;
  /** Temps par kilomètre complet (+ dernier morceau). */
  splits: Array<{ km: number; distM: number; sec: number; paceSec: number; hr?: number; elevDeltaM?: number }>;
}

export interface GlucoseSample {
  t: ISODateTime;
  gL: number; // g/L
}

export interface GlucoseTrace {
  operatorId: string;
  date: ISODate;
  provider: ProviderId;
  samples: GlucoseSample[];
}

// ───────────────────────── Nutrition & hydratation ─────────────────────────

export interface Macros {
  proteinG: number;
  carbsG: number;
  fatG: number;
  kcal: number;
}

export interface MealItem {
  id: string;
  name: string;
  emoji: string;
  /** Portion multiplicateur : 0.5 (−), 1 (=), 1.5 (+)… réglé d'un tap. */
  portion: number;
  base: Macros; // pour portion = 1
  glycemicIndex: number; // 0-100
  confidence: number; // 0-1 (sortie du modèle de vision)
  /** Quantité en grammes (ou mL) pour portion = 1, quand elle est connue. */
  grams?: number;
  removed?: boolean;
}

export interface Meal {
  id: string;
  operatorId: string;
  date: ISODate;
  at: ISODateTime;
  label: string;
  photo: { emoji: string; hue: number } | { url: string };
  items: MealItem[];
  origin: DataOrigin; // 'estimated' (IA) – corrigé par l'opérateur reste 'estimated'
  correctedByOperator: boolean;
  /** Comment le repas a été ajouté. */
  source?: 'photo' | 'manual' | 'seed';
  /** Moteur d'analyse : IA interne de l'entreprise, prototype Claude, table locale ou simulation. */
  analyzer?: 'internal_ai' | 'claude' | 'mock' | 'database';
  addedBy?: Author;
  edited?: EditInfo;
}

export interface HydrationLog {
  id: string;
  operatorId: string;
  at: ISODateTime;
  ml: number;
  origin: DataOrigin;
  label?: string;
  presetId?: string;
  electrolytes?: boolean;
  edited?: EditInfo;
}

// ───────────────────────── Ressenti & douleurs ─────────────────────────

export type BodyZone =
  | 'head'
  | 'neck'
  | 'shoulder_l'
  | 'shoulder_r'
  | 'chest'
  | 'upper_back'
  | 'lower_back'
  | 'elbow_l'
  | 'elbow_r'
  | 'wrist_l'
  | 'wrist_r'
  | 'hip_l'
  | 'hip_r'
  | 'thigh_l'
  | 'thigh_r'
  | 'knee_l'
  | 'knee_r'
  | 'calf_l'
  | 'calf_r'
  | 'ankle_l'
  | 'ankle_r';

export interface PainReport {
  zone: BodyZone;
  intensity: 1 | 2 | 3 | 4 | 5;
}

export interface CheckIn {
  id: string;
  operatorId: string;
  date: ISODate;
  at: ISODateTime;
  mood?: 1 | 2 | 3 | 4 | 5;
  pains: PainReport[];
  /** L'opérateur a explicitement indiqué « aucune douleur ». */
  noPain?: boolean;
  /** Ressenti après une séance précise. */
  activityId?: string;
  context?: 'post_session' | 'pain_entry' | 'morning';
  addedBy?: Author;
  edited?: EditInfo;
}

// ───────────────────────── Récupération (blessures) ─────────────────────────

export interface Injury {
  id: string;
  operatorId: string;
  zone: BodyZone;
  label: string; // ex. « Entorse genou gauche »
  severity: 1 | 2 | 3; // légère / modérée / sévère
  occurredOn: ISODate;
  addedBy: Author;
  status: 'active' | 'resolved';
  returnPlanId?: string;
}

export interface ReturnPhase {
  id: string;
  name: string; // « Protéger », « Remobiliser », « Renforcer », « Retour terrain »
  goal: string;
  startDate: ISODate;
  targetDate: ISODate;
  exerciseIds: string[];
  status: 'done' | 'current' | 'upcoming';
}

export interface ReturnPlan {
  id: string;
  injuryId: string;
  operatorId: string;
  phases: ReturnPhase[];
  createdBy: Author;
  updatedAt: ISODateTime;
}

export interface Exercise {
  id: string;
  name: string;
  zone: BodyZone | 'global';
  sets: number;
  reps?: number;
  holdSec?: number;
  cue: string;
  animation: string; // identifiant d'animation/vidéo
}

export interface ExerciseCompletion {
  id: string;
  operatorId: string;
  exerciseId: string;
  date: ISODate;
  at: ISODateTime;
  painAfter: 0 | 1 | 2 | 3 | 4 | 5;
}

// ───────────────────────── Journal & calendrier ─────────────────────────

export type EventKind =
  | 'exercise_done'
  | 'injury_added'
  | 'injury_resolved'
  | 'plan_updated'
  | 'instruction'
  | 'checkup'
  | 'badge'
  | 'device_paired'
  | 'note';

export interface TimelineEvent {
  id: string;
  operatorId: string;
  at: ISODateTime;
  kind: EventKind;
  title: string;
  detail?: string;
  addedBy: Author | { role: 'system' };
}

export type CalendarKind = 'checkup' | 'staff' | 'training' | 'rehab' | 'plan_milestone';

export interface CalendarItem {
  id: string;
  operatorId: string;
  kind: CalendarKind;
  title: string;
  start: ISODateTime;
  end: ISODateTime;
  location?: string;
  addedBy: Author | { role: 'system' };
  /** Synchronisé vers le calendrier du téléphone (flux ICS). */
  synced: boolean;
  /** Date d'ajout (pour signaler les nouveautés). */
  createdAt?: ISODateTime;
}

/** Rubriques suivies pour les nouveautés (« Nouveau » + compteurs de la barre du bas). */
export type SeenArea = 'home' | 'recup' | 'agenda' | 'profile';

// ───────────────────────── Alertes médecin & audit ─────────────────────────

export type AlertKind =
  | 'no_data'
  | 'score_drop'
  | 'persistent_pain'
  | 'rehab_not_followed'
  | 'consent_revoked';

export type AlertLevel = 'info' | 'watch' | 'act';

export interface Alert {
  id: string;
  operatorId: string;
  kind: AlertKind;
  level: AlertLevel;
  title: string;
  detail: string;
  since: ISODateTime;
  acknowledgedAt?: ISODateTime;
}

/** Journal des actions : chaque création / modification / suppression, par qui, sur quoi. */
export interface AuditEntry {
  id: string;
  operatorId: string; // opérateur concerné
  actorId: string;
  actorRole: Role;
  action: string; // identifiant technique, ex. « meal.update »
  summary: string; // phrase lisible, ex. « Repas modifié : Déjeuner »
  at: ISODateTime;
}

/** Journal des accès du médecin, consultable par l'opérateur. */
export interface AccessLogEntry {
  id: string;
  operatorId: string;
  actorId: string;
  actorRole: Role;
  action: string; // ex. « Consultation du tableau de bord »
  at: ISODateTime;
}

// ───────────────────────── Scores ─────────────────────────

export type ScoreKey = 'sante' | 'forme' | 'sommeil' | 'douleur' | 'nutrition';

export type ConfidenceLevel = 'high' | 'medium' | 'low' | 'none';

export interface ScoreFactor {
  id: string;
  label: string;
  /** Sous-score 0-100, null si la donnée manque. */
  value: number | null;
  weight: number;
  /** Impact signé en points sur le score final (positif = fait monter). */
  impact: number;
  origin: DataOrigin;
  hint: string;
}

export interface ScoreResult {
  key: ScoreKey;
  /** null ⇒ afficher « — » (jamais 0). */
  value: number | null;
  confidence: { level: ConfidenceLevel; ratio: number; reason?: string };
  provisional: boolean; // calibration en cours
  factors: ScoreFactor[];
}
