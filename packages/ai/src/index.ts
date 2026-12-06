/**
 * Agent IA repas — côté serveur uniquement (aucun secret ni photo ne transite hors architecture autorisée).
 *
 * Priorité des fournisseurs (cible entreprise 100 % interne) :
 *  1. Adaptateur programmatique interne injecté via `setMealAiProvider(provider)` ;
 *  2. Passerelle IA interne OpenAI-compatible (`GIX_AI_BASE_URL`, ex. vLLM, Ollama, LiteLLM…) ;
 *  3. Adaptateur prototype Claude (`ANTHROPIC_API_KEY`, désactivé si `GIX_AI_PROVIDER=internal` ou `none`) ;
 *  4. Sinon `aiConfigured() === false` → le client bascule sur la simulation locale (`@gix/core`).
 *
 * Aucune donnée d'identité n'est envoyée : seulement la photo de l'assiette ou le texte du plat.
 */
import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { z } from 'zod';
import { AiUpstreamError, callInternalAiJson, extractJson, type ChatContentPart } from './internal-client';

export { AiUpstreamError, callInternalAiJson, extractJson };

export type AiAnalyzer = 'internal_ai' | 'claude';
export type AiProviderMode = 'custom' | 'internal_ai' | 'claude' | 'none';

export const MODEL = process.env.ANTHROPIC_MODEL_RECOGNIZE ?? process.env.ANTHROPIC_MODEL ?? 'claude-opus-5-5';
export const NUTRITION_MODEL = process.env.ANTHROPIC_MODEL_NUTRITION ?? process.env.ANTHROPIC_MODEL ?? 'claude-sonnet-5-5';

export type ImageMediaType = 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif';

export class AiUnavailableError extends Error {}
export class AiRefusalError extends Error {}

const RecognitionSchema = z.object({
  dish: z.string().describe('Nom court du plat, en français'),
  items: z
    .array(
      z.object({
        name: z.string().describe('Aliment, en français, précis (ex. « Riz basmati cuit »)'),
        emoji: z.string().describe('Un seul emoji représentant l’aliment'),
        grams: z.number().describe('Quantité estimée en grammes (mL pour les boissons)'),
      }),
    )
    .describe('Aliments visibles, du plus important au moins important'),
  confidence: z.number().describe('Confiance globale entre 0 et 1'),
  note: z.string().describe('Remarque courte si l’image est ambiguë, sinon chaîne vide'),
});

const NutritionSchema = z.object({
  items: z.array(
    z.object({
      name: z.string(),
      emoji: z.string(),
      grams: z.number(),
      proteinG: z.number(),
      carbsG: z.number(),
      fatG: z.number(),
      kcal: z.number(),
      glycemicIndex: z.number().describe('Index glycémique estimé de 0 à 100'),
    }),
  ),
  note: z.string().describe('Hypothèse importante (cuisson, sauce…), sinon chaîne vide'),
});

export type Recognition = z.infer<typeof RecognitionSchema> & { analyzer: AiAnalyzer };
export type Nutrition = z.infer<typeof NutritionSchema> & { analyzer: AiAnalyzer };

/** Point de branchement d'un moteur IA interne personnalisé (au même titre que StoreAdapter / Vault). */
export interface MealAiProvider {
  name: string;
  analyzer: AiAnalyzer;
  recognizeMeal(input: { image?: { data: string; mediaType: ImageMediaType }; text?: string }): Promise<Recognition>;
  computeNutrition(input: { dish?: string; items: Array<{ name: string; emoji?: string; grams: number }> }): Promise<Nutrition>;
}

let customProvider: MealAiProvider | null = null;
export function setMealAiProvider(provider: MealAiProvider | null) {
  customProvider = provider;
}

export function resolveAiMode(env: NodeJS.ProcessEnv = process.env): AiProviderMode {
  if (customProvider) return 'custom';
  const explicit = env.GIX_AI_PROVIDER?.trim().toLowerCase();
  if (explicit === 'none' || explicit === 'off' || explicit === 'disabled') return 'none';
  if (explicit === 'internal' || explicit === 'openai_compatible' || explicit === 'openai') {
    return env.GIX_AI_BASE_URL?.trim() ? 'internal_ai' : 'none';
  }
  if (explicit === 'anthropic' || explicit === 'claude') {
    return env.ANTHROPIC_API_KEY?.trim() ? 'claude' : 'none';
  }
  // Mode automatique : priorité stricte à l'IA interne avant le prototype Claude
  if (env.GIX_AI_BASE_URL?.trim()) return 'internal_ai';
  if (env.ANTHROPIC_API_KEY?.trim()) return 'claude';
  return 'none';
}

export function aiInfo(env: NodeJS.ProcessEnv = process.env): { configured: boolean; provider: AiProviderMode } {
  const provider = resolveAiMode(env);
  return { configured: provider !== 'none', provider };
}

/** Moteur IA disponible côté serveur (interne ou prototype). */
export const aiConfigured = () => aiInfo().configured;

let client: Anthropic | null = null;
const getAnthropicClient = () => {
  if (!process.env.ANTHROPIC_API_KEY?.trim()) throw new AiUnavailableError('Aucun moteur IA configuré sur le serveur');
  client ??= new Anthropic();
  return client;
};

const SYSTEM =
  'Tu es un diététicien du sport. Tu analyses des repas pour une application de suivi santé. ' +
  'Réponds en français. Sois réaliste sur les portions : estime les quantités à partir des repères visibles ' +
  '(taille de l’assiette, des couverts, de la main). Ne commente pas la qualité du repas.';

async function runAnthropic<T extends z.ZodType>(schema: T, content: Anthropic.Beta.BetaContentBlockParam[], model: string): Promise<z.infer<T>> {
  try {
    const response = await getAnthropicClient().beta.messages.parse({
      model,
      max_tokens: 2048,
      // Si un classifieur de sécurité refuse, le serveur relance la requête sur un modèle de repli.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'medium', format: betaZodOutputFormat(schema) },
      system: SYSTEM,
      messages: [{ role: 'user', content }],
    });
    if (response.stop_reason === 'refusal') throw new AiRefusalError('Analyse refusée');
    if (!response.parsed_output) throw new Error('Réponse illisible');
    return response.parsed_output as z.infer<T>;
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) throw new AiUnavailableError('Clé API invalide');
    throw e;
  }
}

function normalizeRecognition(r: z.infer<typeof RecognitionSchema>, analyzer: AiAnalyzer): Recognition {
  return {
    ...r,
    items: r.items.filter((i) => i.grams > 0).map((i) => ({ ...i, grams: Math.round(i.grams) })),
    confidence: Math.max(0, Math.min(1, r.confidence)),
    analyzer,
  };
}

function normalizeNutrition(
  r: z.infer<typeof NutritionSchema>,
  inputItems: Array<{ name: string; emoji?: string; grams: number }>,
  analyzer: AiAnalyzer,
): Nutrition {
  return {
    ...r,
    items: r.items.map((i, k) => ({
      ...i,
      emoji: inputItems[k]?.emoji ?? i.emoji,
      grams: Math.round(inputItems[k]?.grams ?? i.grams),
      proteinG: Math.max(0, Math.round(i.proteinG * 10) / 10),
      carbsG: Math.max(0, Math.round(i.carbsG * 10) / 10),
      fatG: Math.max(0, Math.round(i.fatG * 10) / 10),
      kcal: Math.max(0, Math.round(i.kcal)),
      glycemicIndex: Math.max(0, Math.min(100, Math.round(i.glycemicIndex))),
    })),
    analyzer,
  };
}

function internalCfg(step: 'recognize' | 'nutrition') {
  const baseUrl = process.env.GIX_AI_BASE_URL?.trim();
  if (!baseUrl) throw new AiUnavailableError('GIX_AI_BASE_URL absente');
  const model =
    (step === 'recognize' ? process.env.GIX_AI_MODEL_RECOGNIZE : process.env.GIX_AI_MODEL_NUTRITION)?.trim() ||
    process.env.GIX_AI_MODEL?.trim() ||
    'default';
  return { baseUrl, model, apiKey: process.env.GIX_AI_API_KEY?.trim() };
}

/** Étape 1 : reconnaissance (photo de l'assiette, ou description texte « riz poulet 200 g… »). */
export async function recognizeMeal(input: { image?: { data: string; mediaType: ImageMediaType }; text?: string }): Promise<Recognition> {
  const mode = resolveAiMode();
  if (mode === 'none') throw new AiUnavailableError('Aucun moteur IA configuré sur le serveur');
  if (mode === 'custom' && customProvider) {
    const res = await customProvider.recognizeMeal(input);
    return normalizeRecognition(res, res.analyzer ?? customProvider.analyzer);
  }

  const promptText = input.image
    ? 'Identifie le plat et chaque aliment visible avec sa quantité estimée en grammes.'
    : `Voici la description d’un repas : « ${input.text ?? ''} ». Décompose-le en aliments avec une quantité réaliste en grammes (garde les quantités données).`;

  if (mode === 'internal_ai') {
    const content: ChatContentPart[] = [];
    if (input.image) {
      content.push({ type: 'image_url', image_url: { url: `data:${input.image.mediaType};base64,${input.image.data}` } });
    }
    content.push({ type: 'text', text: promptText });
    const raw = await callInternalAiJson(internalCfg('recognize'), {
      system:
        `${SYSTEM} Réponds UNIQUEMENT par un objet JSON valide respectant ce schéma exact : ` +
        `{"dish": string, "items": [{"name": string, "emoji": string, "grams": number}], "confidence": number, "note": string}.`,
      content,
      maxTokens: 2048,
    });
    return normalizeRecognition(RecognitionSchema.parse(raw), 'internal_ai');
  }

  const content: Anthropic.Beta.BetaContentBlockParam[] = [];
  if (input.image) content.push({ type: 'image', source: { type: 'base64', media_type: input.image.mediaType, data: input.image.data } });
  content.push({ type: 'text', text: promptText });
  const r = await runAnthropic(RecognitionSchema, content, MODEL);
  return normalizeRecognition(r, 'claude');
}

/** Étape 2 : calcul des macros sur la liste confirmée par l'opérateur. */
export async function computeNutrition(input: { dish?: string; items: Array<{ name: string; emoji?: string; grams: number }> }): Promise<Nutrition> {
  const mode = resolveAiMode();
  if (mode === 'none') throw new AiUnavailableError('Aucun moteur IA configuré sur le serveur');
  if (mode === 'custom' && customProvider) {
    const res = await customProvider.computeNutrition(input);
    return normalizeNutrition(res, input.items, res.analyzer ?? customProvider.analyzer);
  }

  const list = input.items.map((i) => `- ${i.name} : ${Math.round(i.grams)} g`).join('\n');
  const promptText =
    `Repas${input.dish ? ` « ${input.dish} »` : ''}, quantités confirmées par l’utilisateur :\n${list}\n\n` +
    'Pour chaque aliment, garde exactement le nom et la quantité, et donne protéines, glucides, lipides (g), kcal et index glycémique. ' +
    'Utilise des valeurs de tables nutritionnelles standards (aliment cuit si c’est l’usage).';

  if (mode === 'internal_ai') {
    const raw = await callInternalAiJson(internalCfg('nutrition'), {
      system:
        `${SYSTEM} Réponds UNIQUEMENT par un objet JSON valide respectant ce schéma exact : ` +
        `{"items": [{"name": string, "emoji": string, "grams": number, "proteinG": number, "carbsG": number, "fatG": number, "kcal": number, "glycemicIndex": number}], "note": string}.`,
      content: [{ type: 'text', text: promptText }],
      maxTokens: 2048,
    });
    return normalizeNutrition(NutritionSchema.parse(raw), input.items, 'internal_ai');
  }

  const r = await runAnthropic(NutritionSchema, [{ type: 'text', text: promptText }], NUTRITION_MODEL);
  return normalizeNutrition(r, input.items, 'claude');
}

/** Validation des corps de requête HTTP (taille d'image bornée, types d'image autorisés). */
export const RecognizeBody = z
  .object({
    image: z.object({ data: z.string().max(6_000_000), mediaType: z.enum(['image/jpeg', 'image/png', 'image/webp', 'image/gif']) }).optional(),
    text: z.string().max(500).optional(),
  })
  .refine((b) => b.image || b.text?.trim(), 'Photo ou description requise');

export const NutritionBody = z.object({
  dish: z.string().max(120).optional(),
  items: z.array(z.object({ name: z.string().min(1).max(80), emoji: z.string().max(8).optional(), grams: z.number().positive().max(3000) })).min(1).max(20),
});

/** Gestionnaire commun (serveur API interne, et fonctions de prévisualisation temporaire). */
export async function handleAi(route: 'recognize' | 'nutrition', body: unknown): Promise<{ status: number; json: unknown }> {
  if (!aiInfo().configured) return { status: 503, json: { error: 'no_key', message: 'Aucun moteur IA configuré sur le serveur' } };
  try {
    if (route === 'recognize') {
      const b = RecognizeBody.safeParse(body);
      if (!b.success) return { status: 400, json: { error: 'bad_request', message: b.error.issues[0]?.message } };
      return { status: 200, json: await recognizeMeal(b.data as Parameters<typeof recognizeMeal>[0]) };
    }
    const b = NutritionBody.safeParse(body);
    if (!b.success) return { status: 400, json: { error: 'bad_request', message: b.error.issues[0]?.message } };
    return { status: 200, json: await computeNutrition(b.data) };
  } catch (e) {
    if (e instanceof AiUnavailableError) return { status: 503, json: { error: 'no_key', message: e.message } };
    if (e instanceof AiRefusalError) return { status: 422, json: { error: 'refusal', message: 'Analyse impossible pour cette image' } };
    if (e instanceof AiUpstreamError) {
      return e.status === 429
        ? { status: 429, json: { error: 'rate_limited', message: 'Trop de demandes, réessaie dans un instant' } }
        : { status: 502, json: { error: 'upstream', message: `Erreur moteur IA (${e.status})` } };
    }
    if (e instanceof Anthropic.RateLimitError) return { status: 429, json: { error: 'rate_limited', message: 'Trop de demandes, réessaie dans un instant' } };
    if (e instanceof Anthropic.APIError) return { status: 502, json: { error: 'upstream', message: `Erreur moteur IA (${e.status ?? '?'})` } };
    return { status: 500, json: { error: 'internal', message: (e as Error).message } };
  }
}
