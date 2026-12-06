import { mealGlycemicLoad } from './providers/cgm';
import type { Macros, Meal, MealItem } from './types';
import { atTime, round } from './util';

/** Référentiel aliments (portion type) utilisé par le mock de l'agent IA repas. */
export const FOOD_DB: Record<string, Omit<MealItem, 'id' | 'portion' | 'confidence'>> = {
  oats: { name: "Flocons d'avoine", emoji: '🥣', base: { proteinG: 10, carbsG: 54, fatG: 6, kcal: 310 }, glycemicIndex: 55 },
  skyr: { name: 'Skyr nature', emoji: '🥛', base: { proteinG: 17, carbsG: 6, fatG: 0, kcal: 95 }, glycemicIndex: 30 },
  banana: { name: 'Banane', emoji: '🍌', base: { proteinG: 1, carbsG: 27, fatG: 0, kcal: 105 }, glycemicIndex: 55 },
  eggs: { name: 'Œufs brouillés (3)', emoji: '🍳', base: { proteinG: 19, carbsG: 2, fatG: 15, kcal: 220 }, glycemicIndex: 0 },
  bread: { name: 'Pain complet', emoji: '🍞', base: { proteinG: 7, carbsG: 34, fatG: 2, kcal: 180 }, glycemicIndex: 65 },
  coffee: { name: 'Café', emoji: '☕', base: { proteinG: 0, carbsG: 0, fatG: 0, kcal: 2 }, glycemicIndex: 0 },
  chicken: { name: 'Blanc de poulet', emoji: '🍗', base: { proteinG: 42, carbsG: 0, fatG: 5, kcal: 220 }, glycemicIndex: 0 },
  rice: { name: 'Riz basmati', emoji: '🍚', base: { proteinG: 5, carbsG: 58, fatG: 1, kcal: 260 }, glycemicIndex: 58 },
  broccoli: { name: 'Brocolis', emoji: '🥦', base: { proteinG: 4, carbsG: 7, fatG: 0, kcal: 50 }, glycemicIndex: 15 },
  salmon: { name: 'Pavé de saumon', emoji: '🐟', base: { proteinG: 34, carbsG: 0, fatG: 18, kcal: 300 }, glycemicIndex: 0 },
  sweetpotato: { name: 'Patate douce', emoji: '🍠', base: { proteinG: 3, carbsG: 41, fatG: 0, kcal: 180 }, glycemicIndex: 63 },
  pasta: { name: 'Pâtes complètes', emoji: '🍝', base: { proteinG: 11, carbsG: 66, fatG: 2, kcal: 330 }, glycemicIndex: 50 },
  beef: { name: 'Steak haché 5 %', emoji: '🥩', base: { proteinG: 31, carbsG: 0, fatG: 7, kcal: 190 }, glycemicIndex: 0 },
  salad: { name: 'Salade verte', emoji: '🥗', base: { proteinG: 2, carbsG: 4, fatG: 7, kcal: 85 }, glycemicIndex: 15 },
  lentils: { name: 'Lentilles', emoji: '🫘', base: { proteinG: 13, carbsG: 30, fatG: 1, kcal: 190 }, glycemicIndex: 32 },
  tuna: { name: 'Thon', emoji: '🐟', base: { proteinG: 28, carbsG: 0, fatG: 1, kcal: 120 }, glycemicIndex: 0 },
  wrap: { name: 'Wrap poulet', emoji: '🌯', base: { proteinG: 26, carbsG: 42, fatG: 14, kcal: 410 }, glycemicIndex: 60 },
  shake: { name: 'Shake protéiné', emoji: '🥤', base: { proteinG: 25, carbsG: 4, fatG: 2, kcal: 130 }, glycemicIndex: 25 },
  almonds: { name: 'Amandes', emoji: '🌰', base: { proteinG: 6, carbsG: 5, fatG: 14, kcal: 170 }, glycemicIndex: 0 },
  apple: { name: 'Pomme', emoji: '🍎', base: { proteinG: 0, carbsG: 25, fatG: 0, kcal: 95 }, glycemicIndex: 38 },
  pizza: { name: 'Pizza (2 parts)', emoji: '🍕', base: { proteinG: 24, carbsG: 70, fatG: 22, kcal: 580 }, glycemicIndex: 72 },
  fries: { name: 'Frites', emoji: '🍟', base: { proteinG: 4, carbsG: 48, fatG: 17, kcal: 365 }, glycemicIndex: 75 },
  burger: { name: 'Burger', emoji: '🍔', base: { proteinG: 28, carbsG: 40, fatG: 26, kcal: 520 }, glycemicIndex: 66 },
  cheese: { name: 'Fromage blanc', emoji: '🧀', base: { proteinG: 14, carbsG: 7, fatG: 6, kcal: 135 }, glycemicIndex: 30 },
  quinoa: { name: 'Quinoa', emoji: '🍲', base: { proteinG: 8, carbsG: 39, fatG: 4, kcal: 220 }, glycemicIndex: 53 },
  dates: { name: 'Dattes', emoji: '🌴', base: { proteinG: 1, carbsG: 36, fatG: 0, kcal: 140 }, glycemicIndex: 62 },
  // Complément CIQUAL courant (sport & quotidien)
  avocado: { name: 'Avocat', emoji: '🥑', base: { proteinG: 2, carbsG: 2, fatG: 15, kcal: 160 }, glycemicIndex: 10 },
  olive_oil: { name: "Huile d'olive", emoji: '🫒', base: { proteinG: 0, carbsG: 0, fatG: 10, kcal: 90 }, glycemicIndex: 0 },
  turkey: { name: 'Escalope de dinde', emoji: '🍗', base: { proteinG: 36, carbsG: 0, fatG: 3, kcal: 170 }, glycemicIndex: 0 },
  ham: { name: 'Jambon blanc', emoji: '🍖', base: { proteinG: 19, carbsG: 1, fatG: 3, kcal: 105 }, glycemicIndex: 0 },
  shrimp: { name: 'Crevettes', emoji: '🦐', base: { proteinG: 24, carbsG: 0, fatG: 1, kcal: 105 }, glycemicIndex: 0 },
  tofu: { name: 'Tofu nature', emoji: '🧈', base: { proteinG: 15, carbsG: 2, fatG: 8, kcal: 145 }, glycemicIndex: 15 },
  greek_yogurt: { name: 'Yaourt grec', emoji: '🥛', base: { proteinG: 11, carbsG: 6, fatG: 8, kcal: 140 }, glycemicIndex: 35 },
  peanut_butter: { name: 'Beurre de cacahuète', emoji: '🥜', base: { proteinG: 8, carbsG: 5, fatG: 15, kcal: 185 }, glycemicIndex: 15 },
  green_beans: { name: 'Haricots verts', emoji: '🫛', base: { proteinG: 3, carbsG: 7, fatG: 0, kcal: 45 }, glycemicIndex: 15 },
  courgette: { name: 'Courgettes', emoji: '🥒', base: { proteinG: 2, carbsG: 4, fatG: 0, kcal: 30 }, glycemicIndex: 15 },
  tomato: { name: 'Tomates', emoji: '🍅', base: { proteinG: 1, carbsG: 5, fatG: 0, kcal: 28 }, glycemicIndex: 15 },
  potato: { name: 'Pommes de terre', emoji: '🥔', base: { proteinG: 4, carbsG: 34, fatG: 0, kcal: 155 }, glycemicIndex: 70 },
  chickpeas: { name: 'Pois chiches', emoji: '🫘', base: { proteinG: 13, carbsG: 32, fatG: 4, kcal: 225 }, glycemicIndex: 28 },
  dark_chocolate: { name: 'Chocolat noir 70 %', emoji: '🍫', base: { proteinG: 2, carbsG: 7, fatG: 9, kcal: 115 }, glycemicIndex: 25 },
  orange: { name: 'Orange', emoji: '🍊', base: { proteinG: 1, carbsG: 15, fatG: 0, kcal: 68 }, glycemicIndex: 42 },
  berries: { name: 'Fruits rouges', emoji: '🫐', base: { proteinG: 1, carbsG: 12, fatG: 0, kcal: 55 }, glycemicIndex: 25 },
  bread_white: { name: 'Baguette', emoji: '🥖', base: { proteinG: 6, carbsG: 40, fatG: 1, kcal: 195 }, glycemicIndex: 78 },
};

export type FoodKey = keyof typeof FOOD_DB;

export const PORTION_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;

export function itemMacros(i: MealItem): Macros {
  if (i.removed) return { proteinG: 0, carbsG: 0, fatG: 0, kcal: 0 };
  return {
    proteinG: i.base.proteinG * i.portion,
    carbsG: i.base.carbsG * i.portion,
    fatG: i.base.fatG * i.portion,
    kcal: i.base.kcal * i.portion,
  };
}

export function mealTotals(meals: Meal[]): Macros {
  const t: Macros = { proteinG: 0, carbsG: 0, fatG: 0, kcal: 0 };
  for (const m of meals)
    for (const i of m.items) {
      const x = itemMacros(i);
      t.proteinG += x.proteinG;
      t.carbsG += x.carbsG;
      t.fatG += x.fatG;
      t.kcal += x.kcal;
    }
  return { proteinG: round(t.proteinG), carbsG: round(t.carbsG), fatG: round(t.fatG), kcal: round(t.kcal) };
}

export type GlycemicLevel = 'low' | 'moderate' | 'high';

/** Repères de glycémie (g/L) utilisés pour la courbe estimée. */
export const GLUCOSE_ZONES = { low: 0.7, base: 0.88, high: 1.4 } as const;

/**
 * Glycémie estimée (sans capteur), en g/L : réponse modélisée à partir de la charge glycémique
 * (CG) de chaque repas. Base à jeun 0,88 g/L ; montée progressive en S, pic ≈ 45 min après le repas
 * (+0,014 g/L par point de CG) ; après un repas chargé (CG > 15), petit creux réactionnel vers 2 h 30.
 * C'est une ESTIMATION pédagogique (forme de la courbe), pas une mesure.
 */
export function estimatedGlycemicCurve(date: string, meals: Meal[], nowHour = 24) {
  const pts: Array<{ t: string; v: number; level: GlycemicLevel; forecast?: boolean }> = [];
  // Au-delà de « maintenant », on prolonge en prévision jusqu’à 4 h après le dernier repas.
  const day0 = atTime(date, 0, 0).getTime();
  const lastMealH = meals.reduce((a, m) => Math.max(a, (new Date(m.at).getTime() - day0) / 3_600_000), 0);
  const untilHour = Math.min(24, Math.max(nowHour, lastMealH + 4));
  for (let m = 6 * 60; m <= untilHour * 60; m += 10) {
    const t = atTime(date, 0, m);
    let v: number = GLUCOSE_ZONES.base;
    for (const meal of meals) {
      const dt = (t.getTime() - new Date(meal.at).getTime()) / 60000;
      if (dt < 0 || dt > 240) continue;
      const gl = mealGlycemicLoad(meal);
      v += gl * 0.014 * (dt / 45) ** 2 * Math.exp(2 * (1 - dt / 45));
      if (gl > 15) v -= Math.min(0.25, (gl - 15) * 0.012) * Math.exp(-(((dt - 150) / 35) ** 2));
    }
    v = round(Math.min(2.2, v), 2);
    const forecast = m / 60 > nowHour;
    pts.push({ t: t.toISOString(), v, level: glucoseLevel(v), ...(forecast ? { forecast } : {}) });
  }
  return pts;
}

/** stable (≤ 1,10 g/L) · montée modérée (≤ 1,40) · pic élevé (> 1,40). */
export const glucoseLevel = (v: number): GlycemicLevel => (v <= 1.1 ? 'low' : v <= GLUCOSE_ZONES.high ? 'moderate' : 'high');

/** Lissage de la journée : écart entre le plus haut et le plus bas de la courbe estimée. */
export function glucoseSmoothness(values: number[]): 'smooth' | 'waves' | 'spiky' {
  if (!values.length) return 'smooth';
  const hi = Math.max(...values);
  const lo = Math.min(...values);
  return hi > GLUCOSE_ZONES.high || lo < GLUCOSE_ZONES.low ? 'spiky' : hi - lo > 0.3 ? 'waves' : 'smooth';
}
