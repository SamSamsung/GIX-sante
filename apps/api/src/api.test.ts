import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { buildDemoStore } from '@gix/core';
import { AiUpstreamError, callInternalAiJson, extractJson } from '../../../packages/ai/src/internal-client';
import { actorFromProxyHeaders, issueScopedToken, issueToken, verifyScopedToken, verifyToken } from './auth';
import { JsonFileStore } from './persistence';
import { RetryQueue } from './queue';
import { decrypt, encrypt, EncryptedVault } from './vault';

test('auth : jetons signés HMAC, périmètres séparés (session / calendar / events) et secret proxy', () => {
  const actor = { userId: 'op_lucas', role: 'operator' as const };
  const session = issueToken(actor);
  assert.deepEqual(verifyToken(session), actor);
  assert.equal(verifyToken(`${session}x`), null);
  assert.equal(verifyToken('invalid-token'), null);

  // Un jeton calendrier ne donne PAS accès à une session générale ni à un autre opérateur
  const calTok = issueScopedToken(actor, 'calendar', 60_000, 'op_lucas');
  assert.equal(verifyToken(calTok), null);
  assert.deepEqual(verifyScopedToken(calTok, 'calendar', 'op_lucas'), actor);
  assert.equal(verifyScopedToken(calTok, 'calendar', 'op_karim'), null);
  assert.equal(verifyScopedToken(calTok, 'events'), null);

  // Mode proxy avec GIX_PROXY_SECRET
  const env = { GIX_PROXY_SECRET: 'top-secret-proxy-key' };
  assert.equal(actorFromProxyHeaders({ 'x-auth-user': 'doc_morel', 'x-auth-role': 'doc' }, env), null);
  assert.equal(actorFromProxyHeaders({ 'x-auth-user': 'doc_morel', 'x-auth-role': 'doc', 'x-proxy-secret': 'wrong' }, env), null);
  assert.deepEqual(
    actorFromProxyHeaders({ 'x-auth-user': 'doc_morel', 'x-auth-role': 'doc', 'x-proxy-secret': 'top-secret-proxy-key' }, env),
    { userId: 'doc_morel', role: 'doc' },
  );
});

test('vault : chiffrement AES-256-GCM et écritures concurrentes sérialisées sans corruption', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gix-vault-'));
  try {
    const key = randomBytes(32);
    const box = encrypt(key, 'secret-payload');
    assert.equal(decrypt(key, box), 'secret-payload');
    assert.throws(() => decrypt(randomBytes(32), box));

    const file = join(dir, 'vault.json');
    const v = new EncryptedVault(key, file);
    await Promise.all(Array.from({ length: 12 }, (_, i) => v.set(`garmin:u${i}`, { token: `t${i}` })));

    const v2 = new EncryptedVault(key, file);
    for (let i = 0; i < 12; i++) {
      assert.deepEqual(v2.get(`garmin:u${i}`), { token: `t${i}` });
    }
    await v2.delete('garmin:u0');
    assert.equal(v2.get('garmin:u0'), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('persistence : JsonFileStore sérialise les écritures atomiques concurrentes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gix-store-'));
  try {
    const file = join(dir, 'store.json');
    const adapter = new JsonFileStore(file);
    const store = buildDemoStore(new Date());
    await Promise.all([adapter.save(store), adapter.save(store), adapter.save(store)]);
    const loaded = await adapter.load();
    assert.ok(loaded);
    assert.equal(loaded.version, store.version);
    assert.equal(loaded.users.length, store.users.length);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('queue : reprise, dead-letter callback et historique borné', async () => {
  let failAttempts = 0;
  const deadSeen: string[] = [];
  const q = new RetryQueue(
    (job) => {
      if (job.kind === 'always_fail') {
        failAttempts++;
        throw new Error('boom');
      }
    },
    2,
    { maxHistory: 5, baseDelayMs: 5, onDead: (j) => deadSeen.push(j.id) },
  );
  for (let i = 0; i < 10; i++) q.push('ok', { i });
  q.push('always_fail', {});
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(failAttempts, 2);
  assert.equal(deadSeen.length, 1);
  assert.equal(q.stats().done, 10);
  assert.equal(q.stats().dead, 1);
  assert.ok(q.done.length <= 5, 'done[] reste borné en mémoire');
});

test('internal-client: extractJson gère JSON brut, blocs markdown et texte autour', () => {
  assert.deepEqual(extractJson('{"ok":true,"n":2}'), { ok: true, n: 2 });
  assert.deepEqual(extractJson('```json\n{"items":[{"name":"riz"}]}\n```'), {
    items: [{ name: 'riz' }],
  });
  assert.deepEqual(extractJson('Réponse générée :\n{"total":42}\nFin.'), { total: 42 });
});

test('internal-client: callInternalAiJson gère auth optionnelle, fallback response_format et erreur 429', async () => {
  const seenAuth: Array<string | undefined> = [];
  const seenResponseFormat: unknown[] = [];
  let mode: 'reject_rf_once' | 'no_auth' | 'rate_limit' = 'reject_rf_once';
  let attempt = 0;

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => {
      seenAuth.push(req.headers.authorization);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        response_format?: unknown;
      };
      seenResponseFormat.push(body.response_format);
      attempt += 1;

      if (mode === 'rate_limit') {
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'rate limited' }));
        return;
      }

      if (mode === 'reject_rf_once' && attempt === 1 && body.response_format !== undefined) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'response_format unsupported' }));
        return;
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: '```json\n{"meal":"poulet riz","kcal":620}\n```' } }],
        }),
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

  try {
    // 1. Avec apiKey + fallback automatique lorsque response_format retourne HTTP 400
    const first = await callInternalAiJson(
      { baseUrl, model: 'internal-llama', apiKey: 'secret-internal-key' },
      { system: 'JSON only', content: 'Analyse repas' },
    );
    assert.deepEqual(first, { meal: 'poulet riz', kcal: 620 });
    assert.equal(attempt, 2);
    assert.deepEqual(seenAuth, ['Bearer secret-internal-key', 'Bearer secret-internal-key']);
    assert.ok(seenResponseFormat[0] !== undefined);
    assert.equal(seenResponseFormat[1], undefined);

    // 2. Sans apiKey : aucun en-tête Authorization envoyé
    mode = 'no_auth';
    const second = await callInternalAiJson(
      { baseUrl, model: 'internal-llama' },
      { system: 'JSON only', content: 'Analyse repas' },
    );
    assert.deepEqual(second, { meal: 'poulet riz', kcal: 620 });
    assert.equal(seenAuth[2], undefined);

    // 3. HTTP 429 remonte une AiUpstreamError avec status === 429
    mode = 'rate_limit';
    await assert.rejects(
      () =>
        callInternalAiJson(
          { baseUrl, model: 'internal-llama' },
          { system: 'JSON only', content: 'Analyse repas' },
        ),
      (err: unknown) => err instanceof AiUpstreamError && err.status === 429,
    );
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
});
