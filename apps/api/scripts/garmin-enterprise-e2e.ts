/**
 * Test de bout en bout de l'accès Garmin ENTREPRISE, contre un faux serveur Garmin local :
 * autorisation OAuth 2.0 PKCE → jetons → identifiant → webhooks push et ping → renouvellement du jeton
 * → désinscription depuis Garmin Connect → reconnexion → déconnexion depuis l'app.
 * Lancer : npm run test:garmin (aucun accès réseau extérieur).
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';

const FAKE = 9911;
const PORT = 8799;
const API = `http://localhost:${PORT}`;
const HOOK = 'test-webhook-token-0123456789abcdef';
const today = new Date().toISOString().slice(0, 10);
const daySec = Math.floor(new Date(`${today}T00:00:00Z`).getTime() / 1000);

// ── Faux Garmin ──
const codes = new Map<string, string>(); // code → code_challenge
let accessN = 0;
const valid = new Set<string>();
const calls: string[] = [];
let deregistered = 0;
const fake = createServer(async (req, res) => {
  const url = new URL(req.url!, `http://localhost:${FAKE}`);
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const body = Buffer.concat(chunks).toString();
  calls.push(`${req.method} ${url.pathname}`);
  const json = (code: number, b: unknown) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(b));
  };
  if (url.pathname === '/oauth2Confirm') {
    // Simule l'écran de consentement : on garde le challenge et on renvoie vers redirect_uri
    const code = `code${codes.size + 1}`;
    codes.set(code, url.searchParams.get('code_challenge')!);
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(url.searchParams.get('client_id'), 'test-client');
    res.writeHead(302, { location: `${url.searchParams.get('redirect_uri')}?code=${code}&state=${url.searchParams.get('state')}` });
    return res.end();
  }
  if (url.pathname === '/token') {
    const p = new URLSearchParams(body);
    assert.equal(p.get('client_secret'), 'test-secret');
    if (p.get('grant_type') === 'authorization_code') {
      const challenge = codes.get(p.get('code')!);
      const computed = createHash('sha256').update(p.get('code_verifier')!).digest('base64url');
      if (challenge !== computed) return json(400, { error: 'invalid_grant' });
    } else if (p.get('grant_type') !== 'refresh_token' || !p.get('refresh_token')?.startsWith('refresh')) return json(400, { error: 'invalid_grant' });
    const at = `access${++accessN}`;
    valid.add(at);
    // Le 1er jeton expire tout de suite → force un renouvellement au premier rappel « ping »
    return json(200, { access_token: at, refresh_token: `refresh${accessN}`, expires_in: accessN === 1 ? 1 : 86400, refresh_token_expires_in: 7776000, token_type: 'bearer' });
  }
  const bearer = (req.headers.authorization ?? '').replace('Bearer ', '');
  if (!valid.has(bearer)) return json(401, { error: 'unauthorized' });
  if (url.pathname === '/wellness-api/rest/user/id') return json(200, { userId: 'garmin-user-1' });
  if (url.pathname === '/wellness-api/rest/user/permissions') return json(200, ['ACTIVITY_EXPORT', 'HEALTH_EXPORT']);
  if (url.pathname.startsWith('/wellness-api/rest/backfill/')) {
    res.writeHead(202);
    return res.end();
  }
  if (url.pathname === '/wellness-api/rest/sleeps') {
    return json(200, [{ userId: 'garmin-user-1', summaryId: 's1', calendarDate: today, startTimeInSeconds: daySec - 3600 * 1.5, startTimeOffsetInSeconds: 3600, durationInSeconds: 27000, deepSleepDurationInSeconds: 5400, lightSleepDurationInSeconds: 14400, remSleepInSeconds: 7200, awakeDurationInSeconds: 1200, sleepLevelsMap: { deep: [{ startTimeInSeconds: daySec - 3600, endTimeInSeconds: daySec + 1800 }] }, validation: 'ENHANCED_FINAL' }]);
  }
  if (url.pathname === '/wellness-api/rest/user/registration' && req.method === 'DELETE') {
    deregistered++;
    res.writeHead(204);
    return res.end();
  }
  json(404, {});
});

async function main() {
  await new Promise<void>((r) => fake.listen(FAKE, r));
  const server = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    cwd: new URL('..', import.meta.url).pathname,
    env: {
      ...process.env,
      PORT: String(PORT),
      LOG_LEVEL: 'warn',
      GIX_PUBLIC_URL: API,
      GARMIN_CLIENT_ID: 'test-client',
      GARMIN_CLIENT_SECRET: 'test-secret',
      GARMIN_WEBHOOK_TOKEN: HOOK,
      GARMIN_AUTH_URL: `http://localhost:${FAKE}/oauth2Confirm`,
      GARMIN_TOKEN_URL: `http://localhost:${FAKE}/token`,
      GARMIN_API_BASE: `http://localhost:${FAKE}`,
      GIX_DATA_FILE: '',
      GIX_VAULT_FILE: '',
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  try {
    for (let i = 0; i < 60; i++) {
      if (await fetch(`${API}/api/health`).then((r) => r.ok).catch(() => false)) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    const health = (await (await fetch(`${API}/api/health`)).json()) as { garmin: { enterprise: boolean } };
    assert.equal(health.garmin.enterprise, true, 'Garmin entreprise activé');

    const op = 'op_hugo';
    const { token } = (await (await fetch(`${API}/api/auth/demo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ userId: op }) })).json()) as { token: string };
    const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const devices = async () => ((await (await fetch(`${API}/api/operators/${op}/devices`, { headers: auth })).json()) as { devices: Array<{ id: string; link?: string; active: boolean; lastSyncAt: string | null }> }).devices;

    // Le Doc ne peut pas connecter le compte Garmin à la place de l'opérateur
    const docTok = ((await (await fetch(`${API}/api/auth/demo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ userId: 'doc_morel' }) })).json()) as { token: string }).token;
    assert.equal((await fetch(`${API}/api/operators/${op}/garmin/connect`, { method: 'POST', headers: { authorization: `Bearer ${docTok}`, 'content-type': 'application/json' }, body: '{}' })).status, 403);

    // 1. Autorisation : l'app → Garmin → retour sur le serveur
    const connect = async () => {
      const { url } = (await (await fetch(`${API}/api/operators/${op}/garmin/connect`, { method: 'POST', headers: auth, body: '{}' })).json()) as { url: string };
      const consent = await fetch(url, { redirect: 'manual' });
      const callback = await fetch(consent.headers.get('location')!, { redirect: 'manual' });
      return callback.headers.get('location')!;
    };
    assert.equal(await connect(), `${API}/?garmin=connected`);
    let d = (await devices()).find((x) => x.link === 'garmin_health' && x.active);
    assert.ok(d, 'appareil Garmin créé');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(calls.filter((c) => c.includes('/backfill/')).length, 5, 'historique demandé pour les 5 types');

    // State rejoué ou inconnu → refusé
    const replay = await fetch(`${API}/api/garmin/oauth/callback?code=code1&state=nope`, { redirect: 'manual' });
    assert.match(replay.headers.get('location')!, /garmin=error/);

    // 2. Webhook : mauvais jeton → 404 ; push → données ingérées
    assert.equal((await fetch(`${API}/api/garmin/webhooks/wrong`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 404);
    const push = {
      dailies: [{ userId: 'garmin-user-1', summaryId: 'd1', calendarDate: today, startTimeInSeconds: daySec, startTimeOffsetInSeconds: 3600, durationInSeconds: 86400, steps: 8421, activeKilocalories: 512, restingHeartRateInBeatsPerMinute: 58, averageStressLevel: 31, bodyBatteryChargedValue: 40, bodyBatteryDrainedValue: 35, moderateIntensityDurationInSeconds: 600, vigorousIntensityDurationInSeconds: 900 }],
      activities: [{ userId: 'garmin-user-1', summaryId: 'a1', activityId: 77, activityType: 'RUNNING', activityName: 'Footing', startTimeInSeconds: daySec + 7 * 3600, durationInSeconds: 2400, averageHeartRateInBeatsPerMinute: 148, activeKilocalories: 420 }],
      dailies_unknown_user: [{ userId: 'someone-else' }],
    };
    const r = (await (await fetch(`${API}/api/garmin/webhooks/${HOOK}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(push) })).json()) as { accepted: number };
    assert.equal(r.accepted, 3);
    await new Promise((r) => setTimeout(r, 300));
    const hist = (await (await fetch(`${API}/api/operators/${op}/dashboard`, { headers: auth })).json()) as { scores: Record<string, { value: number | null }> };
    assert.ok(hist.scores, 'tableau de bord OK');
    d = (await devices()).find((x) => x.link === 'garmin_health' && x.active)!;
    assert.ok(d.lastSyncAt, 'synchro enregistrée');

    // 3. Ping : le serveur rappelle Garmin (jeton expiré → renouvelé automatiquement)
    await fetch(`${API}/api/garmin/webhooks/${HOOK}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sleeps: [{ userId: 'garmin-user-1', callbackURL: `http://localhost:${FAKE}/wellness-api/rest/sleeps?uploadStartTimeInSeconds=1&uploadEndTimeInSeconds=2` }] }) });
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(accessN, 2, 'jeton renouvelé');
    // 3b. Webhooks séparés `hrv` et `stressDetails` : enrichissent la nuit et la journée existantes sans rien écraser
    await fetch(`${API}/api/garmin/webhooks/${HOOK}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        hrv: [{ userId: 'garmin-user-1', summaryId: 'h1', calendarDate: today, lastNightAvg: 74, lastNight5MinHigh: 96, startTimeInSeconds: daySec }],
        stressDetails: [{ userId: 'garmin-user-1', summaryId: 'st1', calendarDate: today, timeOffsetBodyBatteryValues: { '0': 82, '36000': 41 } }],
      }),
    });
    await new Promise((r) => setTimeout(r, 300));
    const sleep = (await (await fetch(`${API}/api/operators/${op}/history/sommeil`, { headers: auth })).json()) as { sessions: Array<{ date: string; avgHrv?: number }> };
    const todaySleep = sleep.sessions.find((s) => s.date === today);
    assert.ok(todaySleep, 'nuit reçue par ping');
    assert.equal(todaySleep.avgHrv, 74, 'VFC issue d’un webhook séparé bien fusionnée');
    // Ping vers un autre domaine → refusé (pas de requête vers une adresse arbitraire)
    await fetch(`${API}/api/garmin/webhooks/${HOOK}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sleeps: [{ userId: 'garmin-user-1', callbackURL: 'http://evil.example/x' }] }) });
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(!calls.some((c) => c.includes('evil')));

    // 4. Désinscription depuis Garmin Connect → appareil arrêté
    await fetch(`${API}/api/garmin/webhooks/${HOOK}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ deregistrations: [{ userId: 'garmin-user-1', userAccessToken: 'x' }] }) });
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(!(await devices()).some((x) => x.link === 'garmin_health' && x.active), 'appareil arrêté après désinscription');

    // 5. Reconnexion puis déconnexion depuis l'app → Garmin prévenu
    assert.equal(await connect(), `${API}/?garmin=connected`);
    assert.ok((await devices()).some((x) => x.link === 'garmin_health' && x.active));
    const del = (await (await fetch(`${API}/api/operators/${op}/garmin`, { method: 'DELETE', headers: auth, body: '{}' })).json()) as { disconnected: number };
    assert.equal(del.disconnected, 1);
    assert.equal(deregistered, 1, 'Garmin prévenu (DELETE registration)');
    assert.ok(!(await devices()).some((x) => x.link === 'garmin_health' && x.active));

    console.log('✔ Garmin entreprise : autorisation PKCE, push, ping + renouvellement, désinscription, reconnexion, déconnexion');
  } finally {
    server.kill();
    fake.close();
  }
}

main().catch((e) => {
  console.error('✖', e);
  process.exit(1);
});
