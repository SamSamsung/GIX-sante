import type { ConfidenceLevel, DataOrigin, ScoreFactor, ScoreKey, ScoreResult } from '../types';
import { clamp, round } from '../util';

export interface Component {
  id: string;
  label: string;
  weight: number;
  /** Sous-score 0-100 ; `null` = donnée manquante ; `'na'` = non applicable (sorti du calcul). */
  value: number | null | 'na';
  origin: DataOrigin;
  hint: string;
}

/** En dessous de cette couverture des pondérations, le score n'est pas affiché (« — »). */
export const MIN_COVERAGE = 0.35;
/** Niveau de référence « bon » : un facteur au-dessus fait monter le score, en dessous le fait baisser. */
const REFERENCE = 75;

/**
 * Fraîcheur des données automatiques selon l'ancienneté de la dernière synchro.
 * ≤ 30 h : 1 · ≤ 54 h : 0,7 · ≤ 78 h : 0,45 · au-delà : 0,25.
 */
export function freshnessFactor(hours: number) {
  if (hours <= 30) return 1;
  if (hours <= 54) return 0.7;
  if (hours <= 78) return 0.45;
  return 0.25;
}

export function confidenceLevel(ratio: number, hasValue: boolean): ConfidenceLevel {
  if (!hasValue) return 'none';
  if (ratio >= 0.75) return 'high';
  if (ratio >= 0.5) return 'medium';
  return 'low';
}

/**
 * Agrégation commune à tous les scores :
 *   score = Σ(wᵢ·sᵢ) / Σ(wᵢ) sur les composantes disponibles
 *   couverture = Σ(w disponibles) / Σ(w applicables)
 *   confiance = couverture × fraîcheur
 */
export function aggregate(
  key: ScoreKey,
  components: Component[],
  opts: { freshness: number; freshnessReason?: string; provisional: boolean },
): ScoreResult {
  const applicable = components.filter((c) => c.value !== 'na');
  const available = applicable.filter((c): c is Component & { value: number } => typeof c.value === 'number');
  const wTotal = applicable.reduce((a, c) => a + c.weight, 0);
  const wAvail = available.reduce((a, c) => a + c.weight, 0);
  const coverage = wTotal ? wAvail / wTotal : 0;
  const hasValue = coverage >= MIN_COVERAGE && wAvail > 0;
  const value = hasValue ? round(available.reduce((a, c) => a + c.weight * clamp(c.value), 0) / wAvail) : null;
  const ratio = round(coverage * opts.freshness, 2);
  const level = confidenceLevel(ratio, hasValue);

  const missing = applicable.filter((c) => c.value === null);
  let reason: string | undefined;
  if (opts.freshness < 1 && opts.freshnessReason) reason = opts.freshnessReason;
  else if (missing.length) reason = `Manque : ${missing.map((m) => m.label.toLowerCase()).join(', ')}`;
  if (opts.provisional) reason = reason ? `Calibration en cours · ${reason}` : 'Calibration en cours';

  const factors: ScoreFactor[] = applicable.map((c) => ({
    id: c.id,
    label: c.label,
    value: typeof c.value === 'number' ? round(clamp(c.value)) : null,
    weight: wTotal ? round(c.weight / wTotal, 2) : 0,
    impact: typeof c.value === 'number' && wAvail ? round(((clamp(c.value) - REFERENCE) * c.weight) / wAvail, 1) : 0,
    origin: c.origin,
    hint: c.hint,
  }));

  return { key, value, confidence: { level, ratio, reason }, provisional: opts.provisional, factors };
}

/**
 * Charge d'entraînement (TRIMP de Banister), personnalisée par sexe, FC repos et FC max.
 * Facteurs Banister : homme k = 1,92 / 0,64 ; femme k = 1,67 / 0,86.
 */
export function trimp(
  durationMin: number,
  avgHr: number,
  hrRestOrOpts: number | { hrRest?: number; hrMax?: number; sex?: 'M' | 'F' } = 55,
  hrMaxArg = 190,
) {
  const opts = typeof hrRestOrOpts === 'number' ? { hrRest: hrRestOrOpts, hrMax: hrMaxArg, sex: 'M' as const } : hrRestOrOpts;
  const hrRest = opts.hrRest ?? 55;
  const hrMax = Math.max(hrRest + 30, opts.hrMax ?? 190);
  const x = Math.max(0, Math.min(1, (avgHr - hrRest) / (hrMax - hrRest)));
  const a = opts.sex === 'F' ? 0.86 : 0.64;
  const b = opts.sex === 'F' ? 1.67 : 1.92;
  return round(durationMin * x * a * Math.exp(b * x));
}
