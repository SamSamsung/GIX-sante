import { useEffect, useState, type ReactNode } from 'react';
import { SCORE_KEYS, type DrinkPreset, type ScoreKey, type SeenArea } from '@gix/core';
import type { Tab } from './components/BottomNav';
import { createApi, type Api, type DemoUser, type Unread } from './lib/api';
import { useAutoSync } from './lib/sync';
import { UnreadContext } from './lib/unread';
import { Agenda } from './screens/Agenda';
import { Dashboard } from './screens/Dashboard';
import { DocSpace } from './screens/Doc';
import { Login } from './screens/Login';
import { MealFlow } from './screens/MealFlow';
import { Onboarding } from './screens/Onboarding';
import { Profile } from './screens/Profile';
import { Recup } from './screens/Recup';
import { ScoreDetail } from './screens/ScoreDetail';
import { DrinkSheet } from './widgets/DrinkSheet';

type RouteState = { tab: Tab; score: ScoreKey | null };

const TAB_PATH: Record<Tab, string> = { home: '/', recup: '/recup', agenda: '/agenda', profile: '/profil' };

function parseLocation(): RouteState {
  const path = location.pathname.replace(/\/+$/, '') || '/';
  if (path === '/recup') return { tab: 'recup', score: null };
  if (path === '/agenda') return { tab: 'agenda', score: null };
  if (path === '/profil') return { tab: 'profile', score: null };
  const m = path.match(/^\/score\/([a-z]+)$/);
  if (m && SCORE_KEYS.includes(m[1] as ScoreKey)) return { tab: 'home', score: m[1] as ScoreKey };
  return { tab: 'home', score: null };
}

function pushPath(path: string) {
  try {
    if (location.pathname !== path && location.protocol !== 'file:') history.pushState(null, '', path);
  } catch {
    /* file:// ou iframe restreint : la navigation fonctionne quand même en mémoire */
  }
}

export function App() {
  const initial = parseLocation();
  const [api, setApi] = useState<Api | null>(null);
  const [user, setUser] = useState<DemoUser | null>(null);
  const [tab, setTab] = useState<Tab>(initial.tab);
  const [score, setScore] = useState<ScoreKey | null>(initial.score);
  const [meal, setMeal] = useState(false);
  const [drinks, setDrinks] = useState<DrinkPreset[] | null>(null);
  /** Révision locale : incrémentée à chaque changement (ici ou ailleurs) pour recharger les écrans. */
  const [rev, setRev] = useState(0);
  const [needsOnboarding, setNeedsOnboarding] = useState<boolean | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [unread, setUnread] = useState<Unread | null>(null);
  const [since, setSince] = useState<Record<SeenArea, string | null>>({ home: null, recup: null, agenda: null, profile: null });
  const [homeOpened, setHomeOpened] = useState<string | null>(null);
  const bump = () => setRev((r) => r + 1);

  /** Retour de l'autorisation Garmin (?garmin=connected|refused|error) : message, puis URL nettoyée. */
  const [garminMsg, setGarminMsg] = useState<string | null>(null);
  useEffect(() => {
    createApi().then((a) => {
      const q = new URLSearchParams(location.search);
      const g = q.get('garmin');
      if (g) {
        setGarminMsg(
          g === 'connected'
            ? 'Montre Garmin connectée. Tes données arrivent à chaque synchro de la montre (et l’historique récent dans les minutes qui suivent).'
            : g === 'refused'
              ? 'Connexion Garmin annulée.'
              : `Connexion Garmin impossible : ${q.get('reason') ?? 'erreur inconnue'}`,
        );
        try {
          history.replaceState(null, '', location.pathname);
        } catch {
          /* ignore */
        }
        const me = a.resume();
        if (me) setUser(me);
      }
      if (a.me) setUser(a.me);
      setApi(a);
    });
  }, []);

  // Bouton Retour du téléphone / navigateur synchronisé avec les onglets et les fiches de score
  useEffect(() => {
    const onPop = () => {
      const r = parseLocation();
      setTab(r.tab);
      setScore(r.score);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  // Synchronisation Doc ↔ opérateur : autre onglet, autre appareil (SSE / API), autre rôle.
  useEffect(() => (api ? api.subscribe(bump) : undefined), [api, user?.id]);
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [tab, score, user]);

  // Nouveautés : compteurs à jour à chaque changement (ici ou chez le Doc)
  useEffect(() => {
    if (!api || !user || user.role !== 'operator' || needsOnboarding !== false) return;
    api.unread(user.id).then(setUnread).catch(() => undefined);
  }, [api, user, rev, needsOnboarding]);

  // À l'arrivée sur l'accueil : on fige la dernière visite (pour garder « Nouveau » affiché) puis on marque comme vu
  useEffect(() => {
    if (!api || !user || !unread || homeOpened === user.id) return;
    setHomeOpened(user.id);
    setSince((x) => ({ ...x, home: unread.seenAt.home }));
    api
      .command(user.id, { type: 'seen.mark', area: 'home' })
      .then(() => api.unread(user.id).then(setUnread))
      .catch(() => undefined);
  }, [api, user, unread, homeOpened]);

  // Opérateur jamais inscrit (ou données supprimées) → parcours d'inscription ; synchronise aussi le fuseau horaire si absent
  useEffect(() => {
    if (!api || !user || user.role !== 'operator') {
      setLoadError(null);
      setNeedsOnboarding(false);
      return;
    }
    let alive = true;
    api
      .profile(user.id)
      .then((v) => {
        if (!alive) return;
        setLoadError(null);
        setNeedsOnboarding(!v.profile.onboardedAt);
        if (v.profile.onboardedAt && !v.profile.timeZone) {
          try {
            const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
            if (tz) void api.command(user.id, { type: 'profile.update', timeZone: tz }).catch(() => undefined);
          } catch {
            /* ignore */
          }
        }
      })
      .catch((e) => {
        if (alive) setLoadError((e as Error).message || 'Impossible de charger ton profil');
      });
    return () => {
      alive = false;
    };
  }, [api, user, rev]);

  // Appareils connectés pour de vrai (Garmin Connect) : synchro à l'ouverture, au retour au premier plan et toutes les 5 min
  useAutoSync(api, user?.role === 'operator' && needsOnboarding === false ? user.id : null, bump);

  if (!api) return <div className="screen" aria-busy="true" />;
  if (!user) {
    return (
      <Login
        api={api}
        onPick={async (u) => {
          await api.login(u);
          setTab('home');
          setScore(null);
          pushPath(u.role === 'doc' ? '/doc' : '/');
          setNeedsOnboarding(null);
          setLoadError(null);
          setUnread(null);
          setHomeOpened(null);
          setUser(u);
        }}
      />
    );
  }
  // Avec le SSO de l'entreprise, la session est gérée par le SSO : on recharge simplement l'app
  const logout = () => {
    if (api.sso) {
      location.reload();
      return;
    }
    pushPath('/');
    setUser(null);
  };
  if (user.role === 'doc') return <DocSpace api={api} me={user} rev={rev} onLogout={logout} />;
  if (loadError) {
    return (
      <div className="screen">
        <main className="page" style={{ paddingTop: 48 }}>
          <div className="card">
            <strong className="card-title">Connexion interrompue</strong>
            <p className="muted" style={{ fontSize: 14 }}>{loadError}</p>
            <button className="btn primary" onClick={() => { setLoadError(null); bump(); }}>Réessayer</button>
          </div>
        </main>
      </div>
    );
  }
  if (needsOnboarding === null) return <div className="screen" aria-busy="true" />;
  if (needsOnboarding) return <Onboarding api={api} user={user} onDone={() => { setTab('home'); pushPath('/'); bump(); }} />;

  const openDrinks = async () => {
    try {
      setDrinks((await api.dashboard(user.id)).drinks);
    } catch {
      /* ignore */
    }
  };
  const openScore = (k: ScoreKey) => {
    setScore(k);
    pushPath(`/score/${k}`);
  };
  const closeScore = () => {
    setScore(null);
    pushPath(TAB_PATH[tab]);
  };
  /** Ouvrir un onglet : sa dernière visite est figée pour l'affichage, puis il est marqué comme vu (le compteur s'efface). */
  const goTab = (t: Tab) => {
    const area: SeenArea = t;
    if (unread) setSince((x) => ({ ...x, [area]: unread.seenAt[area] }));
    if (t !== tab || (unread?.counts[area] ?? 0) > 0) {
      api
        .command(user.id, { type: 'seen.mark', area })
        .then(() => api.unread(user.id).then(setUnread))
        .catch(() => undefined);
    }
    setScore(null);
    setTab(t);
    pushPath(TAB_PATH[t]);
  };
  const ctx = { me: user.id, counts: unread?.counts ?? { home: 0, recup: 0, agenda: 0, profile: 0 }, since };
  const wrap = (node: ReactNode) => <UnreadContext.Provider value={ctx}>{node}</UnreadContext.Provider>;
  const overlays = (
    <>
      {garminMsg && (
        <div className="toast" role="status" style={{ whiteSpace: 'normal', width: 'min(92vw, 420px)' }}>
          <span style={{ flex: 1 }}>{garminMsg}</span>
          <button onClick={() => setGarminMsg(null)}>OK</button>
        </div>
      )}
      {meal && <MealFlow api={api} opId={user.id} onClose={() => setMeal(false)} onSaved={bump} />}
      <DrinkSheet
        open={!!drinks}
        drinks={drinks ?? []}
        onClose={() => setDrinks(null)}
        onDrink={async (d) => {
          await api.command(user.id, { type: 'drink.add', presetId: d.id });
          setDrinks(null);
          bump();
        }}
        onSavePresets={async (presets) => {
          await api.command(user.id, { type: 'drinks.setPresets', presets });
          await openDrinks();
          bump();
        }}
      />
    </>
  );

  if (score)
    return wrap(
      <>
        <ScoreDetail api={api} opId={user.id} scoreKey={score} rev={rev} onChanged={bump} onBack={closeScore} onAddMeal={() => setMeal(true)} onAddDrink={openDrinks} />
        {overlays}
      </>,
    );
  if (tab === 'profile') return wrap(<Profile api={api} opId={user.id} rev={rev} onTab={goTab} onLogout={logout} onChanged={bump} />);
  if (tab === 'recup') return wrap(<Recup api={api} opId={user.id} rev={rev} onTab={goTab} onChanged={bump} />);
  if (tab === 'agenda') return wrap(<Agenda api={api} opId={user.id} rev={rev} onTab={goTab} onChanged={bump} />);
  return wrap(
    <>
      <Dashboard api={api} opId={user.id} rev={rev} onOpenScore={openScore} onSwitchProfile={logout} onPhoto={() => setMeal(true)} onTab={goTab} />
      {overlays}
    </>,
  );
}
