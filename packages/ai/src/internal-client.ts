/**
 * Client HTTP minimaliste et sans dépendance tierce pour une IA interne de l'entreprise
 * (passerelle OpenAI-compatible : vLLM, Ollama, LiteLLM, TGI, OpenAI-compatible interne…).
 * Aucune donnée ne sort du réseau interne.
 */

export class AiUpstreamError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface InternalAiConfig {
  baseUrl: string;
  model: string;
  apiKey?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

/** Extrait un objet JSON depuis une réponse LLM (même entourée de ```json ... ``` ou de texte). */
export function extractJson(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('Réponse IA vide');
  try {
    return JSON.parse(trimmed);
  } catch {
    /* poursuit avec l'extraction */
  }
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence?.[1]) {
    try {
      return JSON.parse(fence[1].trim());
    } catch {
      /* poursuit avec l'extraction par accolades */
    }
  }
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) {
    return JSON.parse(trimmed.slice(start, end + 1));
  }
  throw new Error('Réponse IA non JSON');
}

function readMessageContent(body: unknown): string {
  const b = body as {
    choices?: Array<{ message?: { content?: string | Array<{ type?: string; text?: string }> | null } }>;
  } | null;
  const content = b?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p?.text === 'string' ? p.text : ''))
      .join('\n')
      .trim();
  }
  return '';
}

/** Appelle `/chat/completions` sur la passerelle IA interne et renvoie le JSON analysé. */
export async function callInternalAiJson(
  cfg: InternalAiConfig,
  input: { system: string; content: string | ChatContentPart[]; maxTokens?: number },
): Promise<unknown> {
  const f = cfg.fetch ?? fetch;
  const url = `${cfg.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json' };
  if (cfg.apiKey?.trim()) headers.authorization = `Bearer ${cfg.apiKey.trim()}`;

  const basePayload = {
    model: cfg.model,
    temperature: 0.1,
    max_tokens: input.maxTokens ?? 2048,
    messages: [
      { role: 'system', content: input.system },
      { role: 'user', content: input.content },
    ],
  };

  const post = (withResponseFormat: boolean) =>
    f(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(withResponseFormat ? { ...basePayload, response_format: { type: 'json_object' } } : basePayload),
      signal: AbortSignal.timeout(cfg.timeoutMs ?? 60_000),
    });

  let res = await post(true);
  // Certains serveurs/modèles internes (ex. anciennes versions vLLM/Ollama) rejettent `response_format` en 400
  if (res.status === 400) res = await post(false);

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new AiUpstreamError(res.status, errText ? `Erreur moteur IA (${res.status}) : ${errText.slice(0, 160)}` : `Erreur moteur IA (${res.status})`);
  }

  const json = await res.json();
  const text = readMessageContent(json);
  return extractJson(text);
}
