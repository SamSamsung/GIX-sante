import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeTargets, computeReminders, getRecovery, buildDemoStore, buildDashboard, CommandError, computeAlerts, dispatch, docOverview, getAudit, getHistory, mockNutrition, mockRecognize, DEMO_IDS, SCORE_KEYS } from './index';

const now = new Date();
now.setHours(13, 10, 0, 0);
const store = buildDemoStore(now);

test('les 3 profils produisent un tableau de bord', () => {
  for (const id of [DEMO_IDS.lucas, DEMO_IDS.karim, DEMO_IDS.thomas]) {
    const d = buildDashboard(store, id, now);
    const line = SCORE_KEYS.map((k) => `${k}=${d.scores[k].value ?? '—'}(${d.scores[k].confidence.level}${d.scores[k].provisional ? ',prov' : ''})${d.scores[k].trend.dir}`).join(' ');
    console.log(d.operator.callsign, line, '| streak', d.streak.days, '| glucose', d.glucose.mode, '| sync h', d.sync.hoursSince, '| calib', JSON.stringify(d.calibration));
    for (const k of SCORE_KEYS) {
      const v = d.scores[k].value;
      assert.ok(v === null || (v >= 0 && v <= 100));
    }
  }
});

test('GHOST : pas de sync depuis 3 jours → confiance faible, aucune valeur 0 inventée', () => {
  const d = buildDashboard(store, DEMO_IDS.thomas, now);
  assert.ok(d.sync.hoursSince > 48);
  assert.equal(d.scores.nutrition.value, null);
  assert.equal(d.scores.douleur.value, null);
  assert.equal(d.sleep, null);
});

test('ATLAS : calibration jour 5/7 et scores provisoires', () => {
  const d = buildDashboard(store, DEMO_IDS.karim, now);
  assert.equal(d.calibration?.inProgress, true);
  assert.equal(d.calibration?.day, 5);
  assert.equal(d.scores.sommeil.provisional, true);
  assert.equal(d.glucose.mode, 'estimated');
});

test('pas de capteur : glycémie estimée à partir des repas', () => {
  const d = buildDashboard(store, DEMO_IDS.lucas, now);
  assert.equal(d.glucose.mode, 'estimated');
});

test('séance du matin terminée sans ressenti → carte « Comment tu te sens ? »', () => {
  const d = buildDashboard(store, DEMO_IDS.lucas, now);
  assert.ok(d.pendingSession, 'une séance doit attendre son ressenti');
  dispatch(store, { userId: DEMO_IDS.lucas, role: 'operator' }, DEMO_IDS.lucas, { type: 'checkin.submit', activityId: d.pendingSession!.activityId, mood: 4, pains: [], noPain: true }, now);
  assert.equal(buildDashboard(store, DEMO_IDS.lucas, now).pendingSession, null);
});

test('boissons personnalisables et journal des actions', () => {
  const op = { userId: DEMO_IDS.lucas, role: 'operator' as const };
  const before = buildDashboard(store, DEMO_IDS.lucas, now).intake.hydration.drunkMl;
  dispatch(store, op, DEMO_IDS.lucas, { type: 'drink.add', presetId: 'drink_bottle' }, new Date(now.getTime() + 60_000));
  assert.equal(buildDashboard(store, DEMO_IDS.lucas, now).intake.hydration.drunkMl, before + 1000);
  assert.match(getAudit(store, { actorId: DEMO_IDS.lucas })[0].summary, /Ma gourde/);
});

test('contrôle d’accès : un opérateur ne modifie pas les données d’un autre, le Doc oui (et c’est tracé)', () => {
  assert.throws(() => dispatch(store, { userId: DEMO_IDS.lucas, role: 'operator' }, DEMO_IDS.karim, { type: 'pain.add', pains: [{ zone: 'knee_l', intensity: 2 }] }, now), CommandError);
  dispatch(store, { userId: DEMO_IDS.doc, role: 'doc' }, DEMO_IDS.karim, { type: 'pain.add', pains: [{ zone: 'knee_l', intensity: 2 }] }, now);
  const a = getAudit(store, { operatorId: DEMO_IDS.karim })[0];
  assert.equal(a.actorRole, 'doc');
});

test('correction d’une nuit : durée recalculée, valeur d’origine conservée', () => {
  const h = getHistory(store, DEMO_IDS.lucas, 'sommeil', now) as { sessions: Array<{ id: string; start: string; end: string; totals: Record<string, number> }> };
  const s = structuredClone(h.sessions[0]);
  const start = new Date(new Date(s.start).getTime() - 3_600_000).toISOString();
  const res = dispatch(store, { userId: DEMO_IDS.lucas, role: 'operator' }, DEMO_IDS.lucas, { type: 'sleep.update', id: s.id, start, end: s.end }, now) as { edited: { original: { start: string } }; totals: Record<string, number> };
  assert.equal(res.edited.original.start, s.start);
  assert.ok(res.totals.light + res.totals.deep + res.totals.rem > s.totals.light + s.totals.deep + s.totals.rem);
});

test('repas en 2 étapes (simulation) puis ajout à l’historique', () => {
  const rec = mockRecognize({ seed: 'x' });
  const nut = mockNutrition(rec.items);
  assert.ok(nut.items.every((i) => i.kcal > 0));
  dispatch(store, { userId: DEMO_IDS.karim, role: 'operator' }, DEMO_IDS.karim, { type: 'meal.add', label: rec.dish, items: nut.items, source: 'photo', analyzer: 'mock' }, now);
  const n = getHistory(store, DEMO_IDS.karim, 'nutrition', now) as { days: Array<{ meals: unknown[] }> };
  assert.ok(n.days[0].meals.length >= 1);
});

test('espace Doc : GHOST en tête avec une alerte « à traiter »', () => {
  const rows = docOverview(store, DEMO_IDS.doc, now);
  assert.equal(rows[0].operator.id, DEMO_IDS.thomas);
  assert.equal(computeAlerts(store, DEMO_IDS.thomas, now)[0].level, 'act');
});

test('objectifs : la prise de masse donne plus de kcal, la sèche plus de protéines et moins de kcal', () => {
  const personal = { sex: 'M' as const, birthDate: '1995-06-01', heightCm: 180, weightKg: 80, activityLevel: 'active' as const, sessionsPerWeek: 4, diet: 'omnivore' as const };
  const t = (type: 'maintien' | 'prise_de_masse' | 'seche') => computeTargets(personal, { type, pace: 'standard', since: '2026-01-01' }, [], '2026-12-01');
  const m = t('maintien'), pm = t('prise_de_masse'), s = t('seche');
  // Mifflin-St Jeor : 10×80 + 6,25×180 − 5×31 + 5 = 1775 kcal
  assert.equal(m.breakdown.bmr, 1775);
  assert.ok(pm.targets.kcal > m.targets.kcal && s.targets.kcal < m.targets.kcal);
  assert.ok(s.targets.proteinG > m.targets.proteinG);
  assert.equal(m.targets.proteinG, 130); // 1,6 g/kg × 80 arrondi à 5 g
  assert.ok(m.targets.carbsG * 4 + m.targets.proteinG * 4 + m.targets.fatG * 9 - m.targets.kcal < 15);
});

test('changer d’objectif recalcule les cibles du tableau de bord', () => {
  const op = { userId: DEMO_IDS.thomas, role: 'operator' as const };
  const before = buildDashboard(store, DEMO_IDS.thomas, now).intake.targets.kcal;
  dispatch(store, op, DEMO_IDS.thomas, { type: 'profile.update', goal: { type: 'prise_de_masse' } }, now);
  const after = buildDashboard(store, DEMO_IDS.thomas, now).intake.targets.kcal;
  assert.ok(after > before);
  dispatch(store, op, DEMO_IDS.thomas, { type: 'profile.update', goal: { type: 'seche' } }, now);
});

test('inscription de Hugo : montre en calibration, consentement, profil', () => {
  const op = { userId: DEMO_IDS.hugo, role: 'operator' as const };
  dispatch(store, op, DEMO_IDS.hugo, { type: 'onboarding.complete', personal: { sex: 'F', birthDate: '2000-03-02', heightCm: 168, weightKg: 62, activityLevel: 'active', sessionsPerWeek: 4, diet: 'omnivore' }, goal: { type: 'recomposition', pace: 'standard' }, provider: 'garmin', layout: [], consent: ['sleep', 'activity'] }, now);
  const d = buildDashboard(store, DEMO_IDS.hugo, now);
  assert.equal(d.calibration?.inProgress, true);
  assert.equal(d.calibration?.day, 1);
  assert.ok(docOverview(store, DEMO_IDS.doc, now).some((r) => r.operator.id === DEMO_IDS.hugo));
});

test('Récupération : valider un exercice, le Doc décale une phase', () => {
  const r = getRecovery(store, DEMO_IDS.karim, now);
  const plan = r.plans[0];
  const current = plan.phases.find((p) => p.status === 'current')!;
  dispatch(store, { userId: DEMO_IDS.karim, role: 'operator' }, DEMO_IDS.karim, { type: 'exercise.complete', exerciseId: current.exerciseIds[0], painAfter: 2 }, now);
  assert.equal(getRecovery(store, DEMO_IDS.karim, now).completionsToday.length, 1);
  assert.throws(() => dispatch(store, { userId: DEMO_IDS.karim, role: 'operator' }, DEMO_IDS.karim, { type: 'plan.shiftPhase', planId: plan.id, phaseId: current.id, days: 3 }, now), CommandError);
  const before = current.targetDate;
  dispatch(store, { userId: DEMO_IDS.doc, role: 'doc' }, DEMO_IDS.karim, { type: 'plan.shiftPhase', planId: plan.id, phaseId: current.id, days: 3 }, now);
  const after = getRecovery(store, DEMO_IDS.karim, now).plans[0].phases.find((p) => p.id === current.id)!.targetDate;
  assert.notEqual(after, before);
});

test('rappels : jamais plus que le maximum réglé', () => {
  for (const id of [DEMO_IDS.lucas, DEMO_IDS.karim, DEMO_IDS.thomas]) assert.ok(computeReminders(store, id, now).length <= 3);
  dispatch(store, { userId: DEMO_IDS.lucas, role: 'operator' }, DEMO_IDS.lucas, { type: 'notifications.update', enabled: true, maxPerDay: 1 }, now);
  assert.ok(computeReminders(store, DEMO_IDS.lucas, now).length <= 1);
});

test('référentiel : un modèle qui sous-estime le sommeil de 20 % est corrigé ×1,25, rétroactivement', async () => {
  const { buildContext, dispatchOrg, addDays } = await import('./index');
  const c = buildContext(store, DEMO_IDS.thomas, now);
  const d = addDays(c.today, -5);
  const s = c.sleeps.get(d)!;
  const asleep = s.totals.deep + s.totals.light + s.totals.rem;
  assert.ok(Math.abs(asleep - s.normalization!.rawAsleepMin * 1.25) <= 2);
  assert.throws(() => dispatchOrg(store, { userId: DEMO_IDS.thomas, role: 'operator' }, { type: 'norm.setFactor', model: 'Garmin Instinct 2X', metric: 'sleepMin', factor: { scale: 1.1, offset: 0 } }, now));
  dispatchOrg(store, { userId: DEMO_IDS.doc, role: 'doc' }, { type: 'norm.setFactor', model: 'Garmin Instinct 2X', metric: 'sleepMin', factor: { scale: 1.1, offset: 0 } }, now);
  const s2 = buildContext(store, DEMO_IDS.thomas, now).sleeps.get(d)!;
  assert.ok(Math.abs(s2.totals.deep + s2.totals.light + s2.totals.rem - s.normalization!.rawAsleepMin * 1.1) <= 2);
  dispatchOrg(store, { userId: DEMO_IDS.doc, role: 'doc' }, { type: 'norm.setFactor', model: 'Garmin Instinct 2X', metric: 'sleepMin', factor: { scale: 1.25, offset: 0 } }, now);
});

test('multi-capteurs : bague pour le sommeil, montre pour les pas, séances en double fusionnées', async () => {
  const { buildContext } = await import('./index');
  const c = buildContext(store, DEMO_IDS.lucas, now);
  const day = [...c.resolution.days.values()].find((r) => r.used.sleep && r.used.activity)!;
  assert.equal(day.used.sleep, 'dev_lucas_oura');
  assert.equal(day.used.activity, 'dev_lucas_garmin');
  assert.ok(c.resolution.merged.size > 0);
});

test('appairer un capteur et forcer une source', async () => {
  const { buildContext, getDevicesView } = await import('./index');
  const op = { userId: DEMO_IDS.karim, role: 'operator' as const };
  const ring = dispatch(store, op, DEMO_IDS.karim, { type: 'device.pair', provider: 'whoop' }, now) as { id: string };
  assert.equal(buildContext(store, DEMO_IDS.karim, now).resolution.days.get(buildContext(store, DEMO_IDS.karim, now).today)?.used.sleep, ring.id);
  dispatch(store, op, DEMO_IDS.karim, { type: 'sources.set', category: 'sleep', source: 'dev_karim_polar' }, now);
  assert.equal(buildContext(store, DEMO_IDS.karim, now).resolution.days.get(buildContext(store, DEMO_IDS.karim, now).today)?.used.sleep, 'dev_karim_polar');
  assert.ok(getDevicesView(store, DEMO_IDS.karim, now).devices.length >= 3);
});

test('nouveautés : ce que le staff ajoute est compté, et le compteur s’efface une fois vu', async () => {
  const { computeUnread } = await import('./index');
  const before = computeUnread(store, DEMO_IDS.lucas).counts.home;
  dispatch(store, { userId: DEMO_IDS.doc, role: 'doc' }, DEMO_IDS.lucas, { type: 'event.add', kind: 'instruction', title: 'Hydratation renforcée cette semaine' }, new Date(now.getTime() + 120_000));
  assert.equal(computeUnread(store, DEMO_IDS.lucas).counts.home, before + 1);
  dispatch(store, { userId: DEMO_IDS.lucas, role: 'operator' }, DEMO_IDS.lucas, { type: 'seen.mark', area: 'home' }, new Date(now.getTime() + 180_000));
  assert.equal(computeUnread(store, DEMO_IDS.lucas).counts.home, 0);
});

test('Zev : synchro Garmin Connect réelle (clé personnelle) ingérée, puis tous les écrans fonctionnent', async () => {
  const { fetchGarminPersonal } = await import('../../../api/_lib/garmin-personal-client');
  const { getDevicesView, getProfileView, getScoreDetail, computeUnread } = await import('./index');
  const today = now.toISOString().slice(0, 10);
  const day = (n: number) => new Date(now.getTime() - n * 86_400_000).toISOString().slice(0, 10);
  // Faux serveur Garmin au format réel (aucune donnée personnelle)
  const calls: string[] = [];
  const fakeFetch = (async (url: string, init?: RequestInit) => {
    calls.push(url);
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
    if (url.includes('/personal-api-key/token')) {
      assert.equal(auth, 'ApiKey GCDC_test');
      const payload = btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 86_400 })).replace(/=+$/, '');
      return new Response(`eyJhbGciOiJub25lIn0.${payload}.sig`, { status: 200 });
    }
    assert.ok(auth.startsWith('Bearer '));
    if (url.includes('/dailysummaries'))
      return json({ data: [1, 2, 3].map((n) => ({ calendarDate: day(n), movement: { steps: { value: 9000 + n } }, calories: { burnedActive: 500 }, heartRate: { restingValue: 60 }, intensityMinutes: { moderate: 10, vigorous: 20 }, stress: { avgLevel: 25 }, bodyBattery: { minValue: 30, maxValue: 85 } })) });
    if (url.includes('/hrv-service')) return new Response(null, { status: 204 });
    if (url.includes('/activitylist-service')) return json([{ activityId: 42, activityName: 'Course', startTimeGMT: `${day(1)} 18:00:00`, activityType: { typeKey: 'running' }, duration: 1800, averageHR: 150, calories: 350 }]);
    if (url.includes(`dailySleep?date=${day(1)}`))
      return json({ calendarDate: day(1), sleepTimeSeconds: 25200, sleepStartTimestampGMT: Date.parse(`${day(2)}T22:30:00Z`), sleepEndTimestampGMT: Date.parse(`${day(1)}T06:00:00Z`), deepSleepSeconds: 5400, lightSleepSeconds: 13800, remSleepSeconds: 6000, awakeSleepSeconds: 1800 });
    if (url.includes('dailySleep')) return json({ calendarDate: null, sleepTimeSeconds: null });
    return json({}, 404);
  }) as typeof fetch;

  const payload = await fetchGarminPersonal('GCDC_test', { days: 7, today, fetch: fakeFetch, base: 'https://garmin.test' });
  assert.equal(payload.dailies.length, 3);
  assert.equal(payload.sleeps.length, 1);
  const zev = { userId: DEMO_IDS.zev, role: 'operator' as const };
  const r = dispatch(store, zev, DEMO_IDS.zev, { type: 'device.sync', id: 'dev_zev_garmin', payloadType: 'personal_api', payload }, now) as { days: number; sleeps: number; activities: number };
  assert.deepEqual([r.days, r.sleeps, r.activities], [3, 1, 1]);
  // Rejouer la synchro ne crée pas de doublon
  dispatch(store, zev, DEMO_IDS.zev, { type: 'device.sync', id: 'dev_zev_garmin', payloadType: 'personal_api', payload }, now);
  assert.equal(store.activities.filter((a) => a.operatorId === DEMO_IDS.zev).length, 1);
  // Jeton réutilisé : un seul échange de clé
  await fetchGarminPersonal('GCDC_test', { days: 2, today, fetch: fakeFetch, base: 'https://garmin.test' });
  assert.equal(calls.filter((u) => u.includes('/token')).length, 1);

  const d = buildDashboard(store, DEMO_IDS.zev, now);
  assert.ok(d.scores.forme.value !== null || d.scores.sommeil.value !== null);
  for (const k of SCORE_KEYS) getScoreDetail(store, DEMO_IDS.zev, k, now);
  for (const k of ['forme', 'sommeil', 'douleur', 'nutrition'] as const) getHistory(store, DEMO_IDS.zev, k, now);
  getRecovery(store, DEMO_IDS.zev, now);
  getProfileView(store, DEMO_IDS.zev, now);
  computeUnread(store, DEMO_IDS.zev);
  computeAlerts(store, DEMO_IDS.zev, now);
  assert.ok(getDevicesView(store, DEMO_IDS.zev, now).devices[0].lastSyncAt);
  // Le Doc voit Zev et peut déclencher la synchro ; un autre opérateur non
  assert.ok(docOverview(store, DEMO_IDS.doc, now).some((x) => x.operator.id === DEMO_IDS.zev));
  dispatch(store, { userId: DEMO_IDS.doc, role: 'doc' }, DEMO_IDS.zev, { type: 'device.sync', id: 'dev_zev_garmin', payloadType: 'personal_api', payload }, now);
  assert.throws(() => dispatch(store, { userId: DEMO_IDS.lucas, role: 'operator' }, DEMO_IDS.zev, { type: 'device.sync', id: 'dev_zev_garmin', payloadType: 'personal_api', payload }, now), CommandError);
});

test('les scores réagissent tout de suite : séance → Forme, nuit au réveil → Sommeil, douleur → Douleur', () => {
  // Opérateur « neuf » branché sur une vraie montre (format Garmin Connect personnel), à 21 h
  const t = new Date(now);
  t.setHours(21, 0, 0, 0);
  const s = buildDemoStore(t);
  const zev = { userId: DEMO_IDS.zev, role: 'operator' as const };
  const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const day = (n: number) => iso(new Date(t.getTime() - n * 86_400_000));
  const sync = (p: Partial<{ dailies: unknown[]; sleeps: unknown[]; activities: unknown[] }>, at = t) =>
    dispatch(s, zev, DEMO_IDS.zev, { type: 'device.sync', id: 'dev_zev_garmin', payloadType: 'personal_api', payload: { from: day(6), to: day(0), dailies: [], sleeps: [], hrv: [], activities: [], ...p } }, at);
  const scores = (at = t) => buildDashboard(s, DEMO_IDS.zev, at).scores;
  sync({ dailies: [0, 1, 2, 3, 4, 5].map((n) => ({ calendarDate: day(n), movement: { steps: { value: 9000 } }, calories: { burnedActive: 400 }, heartRate: { restingValue: 62 }, bodyBattery: { minValue: 30, maxValue: 75 } })) });
  const f0 = scores().forme.value;

  // 1. Séance enregistrée aujourd'hui → Forme bouge immédiatement
  const gmt = (d: Date) => d.toISOString().slice(0, 19).replace('T', ' ');
  sync({ activities: [{ activityId: 1, activityName: 'Course', startTimeGMT: gmt(new Date(t.getTime() - 2 * 3600_000)), activityType: { typeKey: 'running' }, duration: 1800, averageHR: 150, calories: 300 }] });
  const f1 = scores().forme.value;
  assert.ok(f0 !== null && f1 !== null && f1 > f0, `Forme ${f0} → ${f1}`);

  // 2. Nuit reçue au réveil (le lendemain, 7 h) → Sommeil passe de « pas de donnée » à une valeur
  const morning = new Date(t.getTime() + 10 * 3600_000);
  assert.equal(scores(morning).sommeil.value, null);
  const wakeDate = iso(morning);
  const bed = new Date(morning.getTime() - 8 * 3600_000).getTime();
  sync({ sleeps: [{ calendarDate: wakeDate, sleepTimeSeconds: 7 * 3600, sleepStartTimestampGMT: bed, sleepEndTimestampGMT: morning.getTime(), deepSleepSeconds: 5400, lightSleepSeconds: 13000, remSleepSeconds: 6800, awakeSleepSeconds: 1500 }] }, morning);
  const sl = scores(morning).sommeil.value;
  assert.ok(sl !== null && sl > 0, `Sommeil → ${sl}`);

  // 3. Douleur signalée → Douleur baisse immédiatement
  const d0 = scores(morning).douleur.value;
  dispatch(s, zev, DEMO_IDS.zev, { type: 'pain.add', pains: [{ zone: 'knee_l', intensity: 3 }] }, morning);
  const d1 = scores(morning).douleur.value;
  assert.ok(d1 !== null && (d0 === null || d1 < d0), `Douleur ${d0} → ${d1}`);
  // … et Santé suit
  assert.notEqual(scores(morning).sante.value, null);
});

test('hydratation : l’eau perdue en séance (valeur de la montre, sinon estimée) s’ajoute entièrement à l’objectif boisson', () => {
  const t = new Date(now);
  t.setHours(21, 0, 0, 0);
  const s = buildDemoStore(t);
  const zev = { userId: DEMO_IDS.zev, role: 'operator' as const };
  const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const gmt = (d: Date) => d.toISOString().slice(0, 19).replace('T', ' ');
  const sync = (activities: unknown[]) =>
    dispatch(s, zev, DEMO_IDS.zev, { type: 'device.sync', id: 'dev_zev_garmin', payloadType: 'personal_api', payload: { from: iso(t), to: iso(t), dailies: [], sleeps: [], hrv: [], activities } }, t);
  const hyd = () => buildDashboard(s, DEMO_IDS.zev, t).intake.hydration;
  const h0 = hyd();
  assert.equal(h0.sweatMl, 0);
  assert.equal(h0.drinkTargetMl, h0.baseDrinkMl);
  // Séance avec l'eau perdue mesurée par la montre (Garmin « waterEstimated » = 600 mL)
  sync([{ activityId: 1, activityName: 'Course', startTimeGMT: gmt(new Date(t.getTime() - 3 * 3600_000)), activityType: { typeKey: 'running' }, duration: 3600, averageHR: 155, calories: 700, waterEstimated: 600 }]);
  const h1 = hyd();
  assert.deepEqual(h1.sessions.map((x) => [x.ml, x.source]), [[600, 'watch']]);
  assert.equal(h1.drinkTargetMl - h1.baseDrinkMl, 600);
  // Séance sans valeur montre : estimée sur l'effort (~1 L pour 700 kcal)
  sync([{ activityId: 2, activityName: 'Vélo', startTimeGMT: gmt(new Date(t.getTime() - 1 * 3600_000)), activityType: { typeKey: 'cycling' }, duration: 1800, averageHR: 140, calories: 350 }]);
  const h2 = hyd();
  assert.equal(h2.sessions.length, 2);
  assert.deepEqual(h2.sessions.find((x) => x.source === 'estimated')?.ml, 500);
  assert.equal(h2.drinkTargetMl - h2.baseDrinkMl, 1100);
});

test('glycémie estimée : un repas qui vient d’être pris est prolongé en prévision', async () => {
  const { estimatedGlycemicCurve, toISODate } = await import('./index');
  const day = toISODate(now);
  const at = new Date(now); // repas pris « maintenant » (13 h 10)
  const meal = { id: 'm', operatorId: 'x', date: day, at: at.toISOString(), label: 'Déjeuner', photo: { emoji: '🍚', hue: 0 }, origin: 'estimated', correctedByOperator: false,
    items: [{ id: 'i', name: 'Riz basmati', emoji: '🍚', portion: 1, grams: 200, base: { proteinG: 5, carbsG: 58, fatG: 1, kcal: 260 }, glycemicIndex: 58, confidence: 1 }] } as never;
  const pts = estimatedGlycemicCurve(day, [meal], 13 + 10 / 60);
  const past = pts.filter((p) => !p.forecast);
  const future = pts.filter((p) => p.forecast);
  assert.ok(past.every((p) => p.v === 0.88), 'avant le repas, glycémie à jeun 0,88 g/L');
  assert.ok(future.length >= 17, 'prévision sur ~3 h');
  const peak = Math.max(...future.map((p) => p.v));
  assert.ok(peak > 1.2 && peak < 1.6, `pic de riz plausible en g/L (${peak})`);
  // courbe lisse : pas de saut de plus de 0,25 g/L en 10 min
  assert.ok(pts.every((p, i) => i === 0 || Math.abs(p.v - pts[i - 1].v) <= 0.25));
});

test('Garmin webhooks séparés : hrv et stressDetails arrivés avant ou après sleeps/dailies ne sont jamais perdus', async () => {
  const { ingest, buildContext, toISODate } = await import('./index');
  const s = buildDemoStore(now);
  const devId = 'dev_zev_garmin';
  const d1 = toISODate(now);
  const d2 = toISODate(new Date(now.getTime() - 86_400_000));
  const sec = Math.floor(now.getTime() / 1000);

  // Cas 1 : `hrv` et `stressDetails` arrivent AVANT `sleeps` et `dailies`
  ingest(s, devId, 'push', { hrv: [{ summaryId: 'h1', calendarDate: d1, lastNightAvg: 72, lastNight5MinHigh: 95, startTimeInSeconds: sec }] }, now);
  ingest(s, devId, 'push', { stressDetails: [{ summaryId: 'st1', calendarDate: d1, timeOffsetBodyBatteryValues: { '0': 84, '36000': 38 } }] }, now);
  // Avant l'arrivée de `sleeps`, le support VFC seul ne doit pas fausser le score Sommeil (0 min)
  assert.equal(buildDashboard(s, DEMO_IDS.zev, now).sleep, null);
  ingest(
    s,
    devId,
    'push',
    {
      sleeps: [{ summaryId: 'sl1', calendarDate: d1, startTimeInSeconds: sec - 28800, startTimeOffsetInSeconds: 3600, durationInSeconds: 25200, deepSleepDurationInSeconds: 5400, lightSleepDurationInSeconds: 13800, remSleepInSeconds: 6000, awakeDurationInSeconds: 1200, sleepLevelsMap: {}, validation: 'ENHANCED_FINAL' }],
      dailies: [{ summaryId: 'da1', calendarDate: d1, startTimeInSeconds: sec - 36000, startTimeOffsetInSeconds: 3600, durationInSeconds: 86400, steps: 9500, activeKilocalories: 520, restingHeartRateInBeatsPerMinute: 54, averageStressLevel: 24, bodyBatteryChargedValue: 50, bodyBatteryDrainedValue: 40, moderateIntensityDurationInSeconds: 600, vigorousIntensityDurationInSeconds: 900 }],
    },
    now,
  );
  const c1 = buildContext(s, DEMO_IDS.zev, now);
  assert.equal(c1.sleeps.get(d1)?.avgHrv, 72);
  assert.equal(c1.sleeps.get(d1)?.stagesUnknown, undefined);
  assert.equal(c1.dailies.get(d1)?.bodyBatteryHigh, 84);
  assert.equal(c1.dailies.get(d1)?.steps, 9500);

  // Cas 2 : `sleeps`/`dailies` arrivent AVANT `hrv`/`stressDetails`
  ingest(
    s,
    devId,
    'push',
    {
      sleeps: [{ summaryId: 'sl2', calendarDate: d2, startTimeInSeconds: sec - 86400 - 28800, startTimeOffsetInSeconds: 3600, durationInSeconds: 26000, deepSleepDurationInSeconds: 5400, lightSleepDurationInSeconds: 14600, remSleepInSeconds: 6000, awakeDurationInSeconds: 900, sleepLevelsMap: {}, validation: 'ENHANCED_FINAL' }],
      dailies: [{ summaryId: 'da2', calendarDate: d2, startTimeInSeconds: sec - 86400, startTimeOffsetInSeconds: 3600, durationInSeconds: 86400, steps: 8100, activeKilocalories: 410, restingHeartRateInBeatsPerMinute: 55, averageStressLevel: 26, bodyBatteryChargedValue: 45, bodyBatteryDrainedValue: 40, moderateIntensityDurationInSeconds: 300, vigorousIntensityDurationInSeconds: 600 }],
    },
    now,
  );
  ingest(s, devId, 'push', { hrv: [{ summaryId: 'h2', calendarDate: d2, lastNightAvg: 69, lastNight5MinHigh: 88, startTimeInSeconds: sec - 86400 }] }, now);
  ingest(s, devId, 'push', { stressDetails: [{ summaryId: 'st2', calendarDate: d2, timeOffsetBodyBatteryValues: { '0': 79, '36000': 35 } }] }, now);
  const c2 = buildContext(s, DEMO_IDS.zev, now);
  assert.equal(c2.sleeps.get(d2)?.avgHrv, 69);
  assert.equal(c2.dailies.get(d2)?.bodyBatteryHigh, 79);
  assert.equal(c2.dailies.get(d2)?.steps, 8100);
});

test('consentement granulaire, révocation visible côté Doc, et effacement RGPD complet', async () => {
  const { docRevokedOperators, getScoreDetail, getProfileView } = await import('./index');
  const s = buildDemoStore(now);
  const lucas = { userId: DEMO_IDS.lucas, role: 'operator' as const };
  // Limite le partage au sommeil uniquement
  dispatch(s, lucas, DEMO_IDS.lucas, { type: 'consent.setScope', scope: ['sleep'] }, now);
  const row = docOverview(s, DEMO_IDS.doc, now).find((r) => r.operator.id === DEMO_IDS.lucas)!;
  assert.notEqual(row.scores.sommeil.value, null);
  assert.equal(row.scores.nutrition.value, null);
  assert.throws(() => getScoreDetail(s, DEMO_IDS.lucas, 'nutrition', now, 30, undefined, ['sleep']), CommandError);

  // Révocation → apparaît dans docRevokedOperators sans donnée de santé, et alerte consent_revoked uniquement sans consentement actif
  dispatch(s, lucas, DEMO_IDS.lucas, { type: 'consent.revoke' }, now);
  assert.ok(docRevokedOperators(s, DEMO_IDS.doc).some((u) => u.id === DEMO_IDS.lucas));
  assert.ok(computeAlerts(s, DEMO_IDS.lucas, now).some((a) => a.kind === 'consent_revoked'));
  dispatch(s, lucas, DEMO_IDS.lucas, { type: 'consent.grant' }, now);
  assert.ok(!computeAlerts(s, DEMO_IDS.lucas, now).some((a) => a.kind === 'consent_revoked'));

  // Effacement RGPD complet : supprime calibrations, pesées, seen, docSeen et réinitialise le profil
  dispatch(s, lucas, DEMO_IDS.lucas, { type: 'weight.add', weightKg: 77.5, bodyFatPct: 12.5 }, now);
  assert.ok(getProfileView(s, DEMO_IDS.lucas, now).weights.length > 0);
  dispatch(s, lucas, DEMO_IDS.lucas, { type: 'data.erase' }, now);
  assert.equal(s.weights.filter((w) => w.operatorId === DEMO_IDS.lucas).length, 0);
  assert.equal(s.seen[DEMO_IDS.lucas], undefined);
  assert.equal(s.profiles.find((p) => p.userId === DEMO_IDS.lucas)?.onboardedAt, null);
});

test('fuseau horaire, TRIMP personnalisé, pesées, exercices de phase et nouveautés côté Doc', async () => {
  const { toISODate, localHour, trimp, getProfileView, EXERCISES } = await import('./index');
  // Fuseau horaire : 2026-12-06T23:30:00Z est déjà le 7 décembre à Paris (UTC+1)
  const utcLate = new Date('2026-12-06T23:30:00Z');
  assert.equal(toISODate(utcLate, 'UTC'), '2026-12-06');
  assert.equal(toISODate(utcLate, 'Europe/Paris'), '2026-12-07');
  assert.ok(Math.abs(localHour(utcLate, 'Europe/Paris') - 0.5) < 0.01);

  // TRIMP personnalisé homme vs femme
  const mLoad = trimp(45, 155, { hrRest: 50, hrMax: 190, sex: 'M' });
  const fLoad = trimp(45, 155, { hrRest: 50, hrMax: 190, sex: 'F' });
  assert.notEqual(mLoad, fLoad);
  assert.ok(mLoad > 0 && fLoad > 0);

  // Pesée + modification des exercices d'une phase + nouveautés côté Doc
  const s = buildDemoStore(now);
  const karim = { userId: DEMO_IDS.karim, role: 'operator' as const };
  const doc = { userId: DEMO_IDS.doc, role: 'doc' as const };
  dispatch(s, karim, DEMO_IDS.karim, { type: 'weight.add', weightKg: 82.4 }, now);
  assert.equal(getProfileView(s, DEMO_IDS.karim, now).profile.personal.weightKg, 82.4);

  const plan = getRecovery(s, DEMO_IDS.karim, now).plans[0];
  const current = plan.phases.find((p) => p.status === 'current')!;
  const picked = [EXERCISES[0].id, EXERCISES[3].id];
  dispatch(s, doc, DEMO_IDS.karim, { type: 'plan.setPhaseExercises', planId: plan.id, phaseId: current.id, exerciseIds: picked }, now);
  assert.deepEqual(
    getRecovery(s, DEMO_IDS.karim, now).plans[0].phases.find((p) => p.id === current.id)!.exerciseIds,
    picked,
  );

  // Nouveauté côté Doc puis acquittement
  dispatch(s, karim, DEMO_IDS.karim, { type: 'pain.add', pains: [{ zone: 'knee_l', intensity: 3 }] }, new Date(now.getTime() + 5000));
  const before = docOverview(s, DEMO_IDS.doc, new Date(now.getTime() + 6000)).find((r) => r.operator.id === DEMO_IDS.karim)!.unread;
  assert.ok(before >= 1);
  dispatch(s, doc, DEMO_IDS.karim, { type: 'doc.markSeen' }, new Date(now.getTime() + 10_000));
  const after = docOverview(s, DEMO_IDS.doc, new Date(now.getTime() + 11_000)).find((r) => r.operator.id === DEMO_IDS.karim)!.unread;
  assert.equal(after, 0);
});
