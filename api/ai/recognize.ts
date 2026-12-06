/**
 * Fonction Vercel : étape « recognize » de l'agent IA repas (API Claude).
 * La clé ANTHROPIC_API_KEY se règle dans Vercel → Settings → Environment Variables.
 */
import { handleAi } from '../../packages/ai/src/index';
import { guardVercel, parseJsonBody, type VercelReq, type VercelRes } from '../_lib/guard';

export default async function handler(req: VercelReq, res: VercelRes) {
  if (!guardVercel(req, res, { maxPerMin: 20, scope: 'ai:recognize' })) return;
  if (req.method !== 'POST') return res.status(405).json({ error: 'method_not_allowed' });
  const parsed = parseJsonBody(req.body);
  if (!parsed.ok) return res.status(400).json({ error: 'bad_request', message: 'Corps JSON invalide' });
  const out = await handleAi('recognize', parsed.value);
  res.status(out.status).json(out.json);
}
