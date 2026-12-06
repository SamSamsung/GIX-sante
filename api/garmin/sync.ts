/**
 * Fonction Vercel : synchro réelle Garmin Connect (clé personnelle) pour le mode hors-ligne.
 * GET /api/garmin/sync?operatorId=op_zev&days=30 → réponses Garmin brutes regroupées, que le navigateur
 * ingère ensuite via la commande `device.sync` (même moteur, mêmes droits).
 * La clé reste côté serveur : variable GARMIN_KEY_<ID> (ex. GARMIN_KEY_OP_ZEV) dans Vercel → Environment Variables.
 */
import { fetchGarminPersonal, garminKeyEnvName, GarminPersonalError } from '../_lib/garmin-personal-client';
import { guardVercel, type VercelReq, type VercelRes } from '../_lib/guard';

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export default async function handler(req: VercelReq, res: VercelRes) {
  if (!guardVercel(req, res, { maxPerMin: 15, scope: 'garmin:sync' })) return;
  if (req.method !== 'GET') return res.status(405).json({ error: 'method_not_allowed' });
  const operatorId = one(req.query?.operatorId) ?? '';
  if (!/^[a-z0-9_]{1,40}$/i.test(operatorId)) return res.status(400).json({ error: 'operatorId invalide' });
  const key = process.env[garminKeyEnvName(operatorId)];
  if (!key) return res.status(404).json({ error: 'Aucune clé Garmin configurée pour cet opérateur' });
  try {
    const payload = await fetchGarminPersonal(key, { days: Number(one(req.query?.days) ?? 30) || 30, today: /^\d{4}-\d{2}-\d{2}$/.test(one(req.query?.today) ?? '') ? one(req.query?.today) : undefined });
    res.status(200).json(payload);
  } catch (e) {
    const status = e instanceof GarminPersonalError ? e.status : 502;
    res.status(status).json({ error: e instanceof Error ? e.message : 'Erreur Garmin' });
  }
}
