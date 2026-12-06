/**
 * Fonction Vercel : courbes et tracé d'une séance Garmin (clé personnelle), chargés quand on ouvre la séance.
 * GET /api/garmin/activity?operatorId=op_zev&activityId=123 → réponse Garmin brute (rien n'est stocké côté serveur).
 */
import { fetchGarminActivityDetails, garminKeyEnvName, GarminPersonalError } from '../_lib/garmin-personal-client';
import { guardVercel, type VercelReq, type VercelRes } from '../_lib/guard';

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export default async function handler(req: VercelReq, res: VercelRes) {
  if (!guardVercel(req, res, { maxPerMin: 30, scope: 'garmin:activity' })) return;
  if (req.method !== 'GET') return res.status(405).json({ error: 'method_not_allowed' });
  const operatorId = one(req.query?.operatorId) ?? '';
  const activityId = one(req.query?.activityId) ?? '';
  if (!/^[a-z0-9_]{1,40}$/i.test(operatorId) || !/^\d{1,20}$/.test(activityId)) return res.status(400).json({ error: 'Paramètres invalides' });
  const key = process.env[garminKeyEnvName(operatorId)];
  if (!key) return res.status(404).json({ error: 'Aucune clé Garmin configurée pour cet opérateur' });
  try {
    res.status(200).json(await fetchGarminActivityDetails(key, activityId));
  } catch (e) {
    res.status(e instanceof GarminPersonalError ? e.status : 502).json({ error: e instanceof Error ? e.message : 'Erreur Garmin' });
  }
}
