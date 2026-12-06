/**
 * Contrat de l'agent IA repas (2 étapes) et simulation hors-ligne.
 *  1. Reconnaissance : photo (ou texte) → plat + aliments + quantités estimées, que l'opérateur corrige.
 *  2. Calcul : aliments confirmés + quantités → macros par aliment (protéines, glucides, lipides, kcal, IG).
 * En production les deux étapes appellent le moteur IA côté serveur (packages/ai : IA interne par défaut).
 * Sans moteur IA configuré, la simulation ci-dessous prend le relais.
 */
import { FOOD_DB } from './nutrition';
import type { MealItemInput } from './services';
import { hashString, rng, round } from './util';

export interface RecognizedItem {
  name: string;
  emoji: string;
  grams: number;
}

export interface Recognition {
  dish: string;
  items: RecognizedItem[];
  /** Confiance globale 0-1. */
  confidence: number;
  analyzer: 'internal_ai' | 'claude' | 'mock';
  note?: string;
}

export interface NutritionResult {
  items: MealItemInput[];
  analyzer: 'internal_ai' | 'claude' | 'mock';
  note?: string;
}

/** Grammes de référence par portion du référentiel (pour convertir portion → grammes). */
const PORTION_GRAMS: Record<string, number> = {
  oats: 80, skyr: 150, banana: 120, eggs: 150, bread: 70, coffee: 200, chicken: 150, rice: 200, broccoli: 150, salmon: 140,
  sweetpotato: 200, pasta: 250, beef: 125, salad: 100, lentils: 180, tuna: 120, wrap: 220, shake: 300, almonds: 30, apple: 150,
  pizza: 250, fries: 150, burger: 220, cheese: 150, quinoa: 180, dates: 50,
  avocado: 100, olive_oil: 10, turkey: 150, ham: 90, shrimp: 120, tofu: 125, greek_yogurt: 150, peanut_butter: 30,
  green_beans: 150, courgette: 150, tomato: 150, potato: 200, chickpeas: 150, dark_chocolate: 20, orange: 150, berries: 120, bread_white: 70,
};

const DISHES: Array<{ dish: string; keys: string[] }> = [
  { dish: 'Poulet, riz et brocolis', keys: ['chicken', 'rice', 'broccoli'] },
  { dish: 'Saumon, patate douce et salade', keys: ['salmon', 'sweetpotato', 'salad'] },
  { dish: 'Pâtes au bœuf', keys: ['beef', 'pasta', 'salad'] },
  { dish: 'Bol de lentilles et œufs', keys: ['lentils', 'eggs', 'salad'] },
  { dish: 'Porridge, skyr et banane', keys: ['oats', 'skyr', 'banana'] },
  { dish: 'Wrap poulet et pomme', keys: ['wrap', 'apple'] },
];

const normalize = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

const STOP = new Set(['avec', 'nature', 'blanc', 'pave', 'verte', 'complet', 'completes', 'parts', 'flocons', 'des', 'les', 'aux', 'de', 'du']);
const KEYWORDS = Object.entries(FOOD_DB).map(([k, f]) => ({
  key: k,
  food: f,
  words: [k.replace(/_/g, ' '), ...normalize(f.name).split(/[^a-z]+/).filter((w) => w.length > 2 && !STOP.has(w))],
}));

/** Cherche un aliment du référentiel par son nom (pour la simulation et la saisie manuelle). */
export function findFood(name: string): [string, (typeof FOOD_DB)[string]] | undefined {
  const n = normalize(name);
  const hit = KEYWORDS.find((k) => k.words.some((w) => n.includes(w)));
  return hit ? [hit.key, hit.food] : undefined;
}

/** Résout un aliment dans la table locale CIQUAL si trouvé (sans appel IA). */
export function lookupLocalItem(i: RecognizedItem): MealItemInput | null {
  const found = findFood(i.name);
  if (!found) return null;
  const g = PORTION_GRAMS[found[0]] ?? 100;
  const b = found[1].base;
  const k = i.grams / g;
  return {
    name: i.name,
    emoji: i.emoji || found[1].emoji,
    grams: i.grams,
    proteinG: round(b.proteinG * k, 1),
    carbsG: round(b.carbsG * k, 1),
    fatG: round(b.fatG * k, 1),
    kcal: Math.round(b.kcal * k),
    glycemicIndex: found[1].glycemicIndex,
  };
}

export function mockRecognize(input: { text?: string; seed?: string }): Recognition {
  if (input.text?.trim()) {
    const parts = input.text.split(/,| et | avec |\+/i).map((p) => p.trim()).filter(Boolean);
    const items = parts.map((p) => {
      const qty = p.match(/(\d+)\s*(g|gr|grammes|ml)/i);
      const found = findFood(p);
      const key = found?.[0];
      return {
        name: found ? found[1].name : p.replace(/(\d+)\s*(g|gr|grammes|ml)/i, '').trim() || p,
        emoji: found ? found[1].emoji : '🍽️',
        grams: qty ? Number(qty[1]) : key ? PORTION_GRAMS[key] : 150,
      };
    });
    const dish = items.map((i) => i.name.toLowerCase()).join(', ');
    return { dish: dish.charAt(0).toUpperCase() + dish.slice(1), items, confidence: 0.6, analyzer: 'mock', note: 'Simulation : quantités par défaut quand elles ne sont pas précisées.' };
  }
  const r = rng(hashString(input.seed ?? String(Date.now())));
  const d = DISHES[Math.floor(r.next() * DISHES.length)];
  return {
    dish: d.dish,
    items: d.keys.map((k) => ({ name: FOOD_DB[k].name, emoji: FOOD_DB[k].emoji, grams: Math.round((PORTION_GRAMS[k] * r.range(0.8, 1.25)) / 5) * 5 })),
    confidence: round(r.range(0.7, 0.92), 2),
    analyzer: 'mock',
    note: 'Simulation locale : aucun moteur IA connecté.',
  };
}

/** Densité moyenne par défaut (pour 100 g) quand l'aliment est inconnu du référentiel. */
const DEFAULT_PER100 = { proteinG: 8, carbsG: 15, fatG: 6, kcal: 150, glycemicIndex: 50 };

export function mockNutrition(items: RecognizedItem[]): NutritionResult {
  return {
    analyzer: 'mock',
    note: 'Simulation : macros tirées du référentiel interne.',
    items: items.map((i) => {
      const hit = lookupLocalItem(i);
      if (hit) return hit;
      const k = i.grams / 100;
      return {
        name: i.name,
        emoji: i.emoji,
        grams: i.grams,
        proteinG: round(DEFAULT_PER100.proteinG * k, 1),
        carbsG: round(DEFAULT_PER100.carbsG * k, 1),
        fatG: round(DEFAULT_PER100.fatG * k, 1),
        kcal: Math.round(DEFAULT_PER100.kcal * k),
        glycemicIndex: DEFAULT_PER100.glycemicIndex,
      };
    }),
  };
}
