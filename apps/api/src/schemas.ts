/**
 * Validation Zod des commandes reçues par l'API REST (`/api/operators/:id/commands` et `/api/normalization/commands`).
 * Garantit qu'un corps malformé renvoie un HTTP 400 propre plutôt qu'une erreur 500 ou une corruption du store.
 */
import { z } from 'zod';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date attendue au format AAAA-MM-JJ');
const isoDateTime = z.string().min(10).max(40);
const shortStr = (max = 120) => z.string().max(max);
const mood = z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5)]);
const bodyZone = z.enum([
  'head', 'neck', 'shoulder_l', 'shoulder_r', 'chest', 'upper_back', 'lower_back',
  'elbow_l', 'elbow_r', 'wrist_l', 'wrist_r', 'hip_l', 'hip_r', 'thigh_l', 'thigh_r',
  'knee_l', 'knee_r', 'calf_l', 'calf_r', 'ankle_l', 'ankle_r',
]);
const painReport = z.object({ zone: bodyZone, intensity: mood });
const activityType = z.enum(['run', 'strength', 'bike', 'swim', 'hike', 'mobility', 'combat', 'other']);
const providerId = z.enum(['garmin', 'polar', 'apple_health', 'health_connect', 'suunto', 'whoop', 'oura', 'freestyle_libre', 'dexcom', 'manual', 'ai_vision']);
const consentScope = z.enum(['sleep', 'activity', 'heart', 'nutrition', 'glucose', 'pain', 'injuries']);
const widgetId = z.enum(['scores', 'checkin', 'glucose', 'sleep', 'protein', 'intake', 'events', 'calendar']);
const widgetPref = z.object({ id: widgetId, visible: z.boolean() });
const goalType = z.enum(['maintien', 'prise_de_masse', 'seche', 'recomposition', 'endurance', 'reprise']);
const goalPace = z.enum(['douce', 'standard', 'rapide']);
const activityLevel = z.enum(['sedentary', 'light', 'active', 'very_active']);
const diet = z.enum(['omnivore', 'vegetarien', 'vegan', 'sans_porc', 'halal']);

const personalInfo = z.object({
  sex: z.enum(['M', 'F']),
  birthDate: isoDate,
  heightCm: z.number().finite().min(100).max(250),
  weightKg: z.number().finite().min(30).max(250),
  bodyFatPct: z.number().finite().min(2).max(60).optional(),
  activityLevel,
  sessionsPerWeek: z.number().finite().min(0).max(21),
  sleepNeedMin: z.number().finite().min(240).max(720).optional(),
  diet,
});

const mealItemInput = z.object({
  id: z.string().max(80).optional(),
  name: z.string().min(1).max(80),
  emoji: z.string().max(12).optional(),
  grams: z.number().finite().min(0).max(5000),
  proteinG: z.number().finite().min(0).max(1000),
  carbsG: z.number().finite().min(0).max(1000),
  fatG: z.number().finite().min(0).max(1000),
  kcal: z.number().finite().min(0).max(10000),
  glycemicIndex: z.number().finite().min(0).max(100).optional(),
  removed: z.boolean().optional(),
});

const drinkPreset = z.object({
  id: z.string().max(60),
  label: z.string().min(1).max(40),
  ml: z.number().finite().min(10).max(5000),
  electrolytes: z.boolean(),
  icon: z.enum(['bottle', 'glass', 'electrolytes', 'cup']),
});

export const CommandSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('drink.add'), presetId: z.string().min(1).max(60) }),
  z.object({ type: z.literal('drink.update'), id: z.string().min(1).max(80), ml: z.number().finite().min(10).max(5000), label: shortStr(40).optional(), electrolytes: z.boolean().optional() }),
  z.object({ type: z.literal('drink.delete'), id: z.string().min(1).max(80) }),
  z.object({ type: z.literal('drinks.setPresets'), presets: z.array(drinkPreset).min(1).max(8) }),
  z.object({ type: z.literal('checkin.submit'), activityId: z.string().max(80).optional(), mood: mood.optional(), pains: z.array(painReport).max(21), noPain: z.boolean().optional() }),
  z.object({ type: z.literal('pain.add'), pains: z.array(painReport).min(1).max(21), at: isoDateTime.optional(), note: shortStr(400).optional() }),
  z.object({ type: z.literal('checkin.update'), id: z.string().min(1).max(80), pains: z.array(painReport).max(21), mood: mood.nullable().optional() }),
  z.object({ type: z.literal('checkin.delete'), id: z.string().min(1).max(80) }),
  z.object({ type: z.literal('sleep.update'), id: z.string().min(1).max(80), start: isoDateTime, end: isoDateTime, wakeFeeling: mood.nullable().optional() }),
  z.object({ type: z.literal('sleep.add'), start: isoDateTime, end: isoDateTime, nap: z.boolean(), wakeFeeling: mood.optional() }),
  z.object({ type: z.literal('sleep.delete'), id: z.string().min(1).max(80) }),
  z.object({ type: z.literal('activity.add'), start: isoDateTime, durationMin: z.number().finite().min(1).max(600), activityType, label: shortStr(80), rpe: z.number().finite().min(1).max(10) }),
  z.object({ type: z.literal('activity.update'), id: z.string().min(1).max(80), durationMin: z.number().finite().min(1).max(600).optional(), rpe: z.number().finite().min(1).max(10).optional(), label: shortStr(80).optional(), activityType: activityType.optional() }),
  z.object({ type: z.literal('activity.delete'), id: z.string().min(1).max(80) }),
  z.object({ type: z.literal('steps.update'), date: isoDate, steps: z.number().finite().min(0).max(100_000) }),
  z.object({ type: z.literal('meal.add'), label: shortStr(120), at: isoDateTime.optional(), items: z.array(mealItemInput).min(1).max(30), source: z.enum(['photo', 'manual']), analyzer: z.enum(['internal_ai', 'claude', 'mock', 'database']), emoji: shortStr(12).optional() }),
  z.object({ type: z.literal('meal.update'), id: z.string().min(1).max(80), label: shortStr(120).optional(), items: z.array(mealItemInput).max(30) }),
  z.object({ type: z.literal('meal.delete'), id: z.string().min(1).max(80) }),
  z.object({ type: z.literal('layout.set'), layout: z.array(widgetPref).max(16) }),
  z.object({ type: z.literal('injury.add'), zone: bodyZone, label: shortStr(80), severity: z.union([z.literal(1), z.literal(2), z.literal(3)]), occurredOn: isoDate }),
  z.object({ type: z.literal('injury.resolve'), id: z.string().min(1).max(80) }),
  z.object({ type: z.literal('event.add'), kind: z.enum(['instruction', 'note']), title: z.string().min(1).max(140), detail: shortStr(600).optional() }),
  z.object({ type: z.literal('calendar.add'), kind: z.enum(['checkup', 'staff', 'training']), title: shortStr(120), start: isoDateTime, durationMin: z.number().finite().min(5).max(480), location: shortStr(120).optional() }),
  z.object({ type: z.literal('consent.revoke') }),
  z.object({ type: z.literal('consent.grant'), scope: z.array(consentScope).max(10).optional() }),
  z.object({ type: z.literal('consent.setScope'), scope: z.array(consentScope).max(10) }),
  z.object({ type: z.literal('profile.update'), personal: personalInfo.partial().optional(), goal: z.object({ type: goalType.optional(), pace: goalPace.optional(), targetWeightKg: z.number().finite().min(30).max(250).optional() }).optional(), timeZone: shortStr(64).optional() }),
  z.object({ type: z.literal('weight.add'), weightKg: z.number().finite().min(30).max(250), bodyFatPct: z.number().finite().min(2).max(60).optional(), date: isoDate.optional() }),
  z.object({ type: z.literal('notifications.update'), enabled: z.boolean(), maxPerDay: z.number().finite().min(0).max(6) }),
  z.object({ type: z.literal('onboarding.complete'), personal: personalInfo, goal: z.object({ type: goalType, pace: goalPace, targetWeightKg: z.number().finite().min(30).max(250).optional() }), provider: z.union([providerId, z.literal('none')]), layout: z.array(widgetPref).max(16), consent: z.array(consentScope).max(10), timeZone: shortStr(64).optional() }),
  z.object({ type: z.literal('data.erase') }),
  z.object({ type: z.literal('exercise.complete'), exerciseId: z.string().min(1).max(60), painAfter: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5)]) }),
  z.object({ type: z.literal('plan.shiftPhase'), planId: z.string().min(1).max(80), phaseId: z.string().min(1).max(80), days: z.number().finite().min(-60).max(60) }),
  z.object({ type: z.literal('plan.setPhaseExercises'), planId: z.string().min(1).max(80), phaseId: z.string().min(1).max(80), exerciseIds: z.array(z.string().min(1).max(60)).min(1).max(12) }),
  z.object({ type: z.literal('device.pair'), provider: providerId, model: shortStr(80).optional() }),
  z.object({ type: z.literal('device.remove'), id: z.string().min(1).max(80) }),
  z.object({ type: z.literal('device.sync'), id: z.string().min(1).max(80), payloadType: z.string().min(1).max(40), payload: z.unknown() }),
  z.object({ type: z.literal('device.recalibrate'), id: z.string().min(1).max(80) }),
  z.object({ type: z.literal('sources.set'), category: z.enum(['sleep', 'heart', 'activity', 'workouts']), source: z.string().min(1).max(80) }),
  z.object({ type: z.literal('seen.mark'), area: z.enum(['home', 'recup', 'agenda', 'profile']) }),
  z.object({ type: z.literal('doc.markSeen') }),
]);

const normMetric = z.enum(['sleepMin', 'deepMin', 'remMin', 'awakeMin', 'hrv', 'restingHr', 'steps', 'activeKcal', 'energy']);

export const OrgCommandSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('norm.setReference'), model: z.string().min(1).max(80) }),
  z.object({ type: z.literal('norm.setFactor'), model: z.string().min(1).max(80), metric: normMetric, factor: z.object({ scale: z.number().finite().min(0.1).max(5), offset: z.number().finite().min(-100).max(100) }).nullable() }),
  z.object({ type: z.literal('norm.resetModel'), model: z.string().min(1).max(80) }),
  z.object({ type: z.literal('norm.learn') }),
]);
