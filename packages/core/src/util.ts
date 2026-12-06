import type { ISODate } from './types';

/** PRNG déterministe (mulberry32) pour des données fictives reproductibles. */
export function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    range: (min: number, max: number) => min + (max - min) * next(),
    int: (min: number, max: number) => Math.floor(min + (max - min + 1) * next()),
    normal: (mean: number, sd: number) => {
      const u = Math.max(next(), 1e-9);
      const v = next();
      return mean + sd * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    },
    pick: <T>(arr: readonly T[]): T => arr[Math.floor(next() * arr.length)],
    chance: (p: number) => next() < p,
  };
}
export type Rng = ReturnType<typeof rng>;

export const hashString = (s: string) => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
};

export const clamp = (v: number, min = 0, max = 100) => Math.min(max, Math.max(min, v));
export const round = (v: number, d = 0) => Math.round(v * 10 ** d) / 10 ** d;
export const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
export const sd = (xs: number[]) => {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) ** 2)));
};

const pad = (n: number) => String(n).padStart(2, '0');

/** Date locale → "YYYY-MM-DD" (avec fuseau horaire IANA optionnel). */
export const toISODate = (d: Date, timeZone?: string): ISODate => {
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d);
      const get = (t: string) => parts.find((p) => p.type === t)?.value;
      const y = get('year'), m = get('month'), day = get('day');
      if (y && m && day) return `${y}-${m}-${day}`;
    } catch {
      /* fuseau invalide : repli sur l'heure locale */
    }
  }
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

/** Heure décimale dans le fuseau horaire de l'opérateur (0-24). */
export const localHour = (d: Date, timeZone?: string): number => {
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d);
      const h = Number(parts.find((p) => p.type === 'hour')?.value);
      const m = Number(parts.find((p) => p.type === 'minute')?.value);
      if (Number.isFinite(h) && Number.isFinite(m)) return (h % 24) + m / 60;
    } catch {
      /* repli sur l'heure locale */
    }
  }
  return d.getHours() + d.getMinutes() / 60;
};

export const fromISODate = (s: ISODate): Date => {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
};
export const addDays = (s: ISODate, n: number): ISODate => {
  const d = fromISODate(s);
  d.setDate(d.getDate() + n);
  return toISODate(d);
};
export const daysBetween = (a: ISODate, b: ISODate) =>
  Math.round((fromISODate(b).getTime() - fromISODate(a).getTime()) / 86_400_000);
export const atTime = (day: ISODate, hours: number, minutes = 0): Date => {
  const d = fromISODate(day);
  d.setHours(0, 0, 0, 0);
  d.setMinutes(Math.round(hours * 60 + minutes));
  return d;
};
export const hoursSince = (iso: string | null | undefined, now: Date) =>
  iso ? (now.getTime() - new Date(iso).getTime()) / 3_600_000 : Infinity;

let idCounter = 0;
export const uid = (prefix: string) =>
  `${prefix}_${Date.now().toString(36)}${(idCounter++).toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
