import { Award, Bell, Camera, Dumbbell, Flame, GlassWater, Moon, RefreshCw, SlidersHorizontal, Sparkles, Watch } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { DashboardDTO, DrinkPreset, ScoreKey, WidgetId, WidgetPref } from '@gix/core';
import { fmtVolume } from '../components/DrinkIcon';
import { BottomNav, type Tab } from '../components/BottomNav';
import { Sheet } from '../components/Sheet';
import { NewSessionSheet } from '../components/NewSessionSheet';
import type { Api } from '../lib/api';
import { haptic, setThemeColor, timeAgo } from '../lib/ui';
import { CheckInCard, PainSheet, type Mood } from '../widgets/CheckIn';
import { DrinkSheet } from '../widgets/DrinkSheet';
import { CustomizeSheet } from '../widgets/CustomizeSheet';
import { GlucoseWidget } from '../widgets/GlucoseWidget';
import { CalendarWidget, EventsWidget } from '../widgets/ListWidgets';
import { IntakeWidget, ProteinWidget } from '../widgets/NutritionWidgets';
import { ScoresWidget } from '../widgets/ScoresWidget';
import { SleepWidget } from '../widgets/SleepWidget';

interface Props {
  api: Api;
  opId: string;
  onOpenScore: (k: ScoreKey) => void;
  onSwitchProfile: () => void;
  onPhoto: () => void;
  onTab: (t: Tab) => void;
  rev: number;
}

const BADGE_ICON = { flame: Flame, beef: Award, moon: Moon } as Record<string, typeof Flame>;

export function Dashboard({ api, opId, onOpenScore, onSwitchProfile, onPhoto, onTab, rev }: Props) {
  const [d, setD] = useState<DashboardDTO | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checkMood, setCheckMood] = useState<Mood | null>(null);
  const [drinkOpen, setDrinkOpen] = useState(false);
  const [sessionOpen, setSessionOpen] = useState(false);
  const [customize, setCustomize] = useState(false);
  const [badges, setBadges] = useState(false);
  const [toast, setToast] = useState<{ text: string; undo?: () => void } | null>(null);
  const [bump, setBump] = useState(false);

  const load = useCallback(
    () =>
      api
        .dashboard(opId)
        .then((next) => {
          setError(null);
          setD(next);
        })
        .catch((e) => setError((e as Error).message || 'Impossible de charger le tableau de bord')),
    [api, opId],
  );
  useEffect(() => {
    setThemeColor('#F5F7F5');
    load();
  }, [load, rev]);
  // Notifications du téléphone (si autorisées) : chaque rappel n'est montré qu'une fois
  useEffect(() => {
    if (!d?.reminders.length || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    let seen: string[] = [];
    try {
      seen = JSON.parse(localStorage.getItem('gix-reminders-seen') ?? '[]');
    } catch {
      seen = [];
    }
    for (const r of d.reminders.filter((x) => !seen.includes(x.id))) {
      try {
        new Notification(r.title, { body: r.body, icon: 'icon.svg', tag: r.id });
      } catch {
        /* certaines plateformes exigent un service worker : le rappel reste visible dans l'app */
      }
      seen.push(r.id);
    }
    try {
      localStorage.setItem('gix-reminders-seen', JSON.stringify(seen.slice(-50)));
    } catch {
      /* stockage indisponible */
    }
  }, [d?.reminders]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3500);
    return () => clearTimeout(t);
  }, [toast]);

  const addDrink = async (p: DrinkPreset) => {
    const log = (await api.command(opId, { type: 'drink.add', presetId: p.id })) as { id: string };
    setDrinkOpen(false);
    await load();
    setBump(true);
    setTimeout(() => setBump(false), 400);
    setToast({
      text: `+ ${p.label} (${fmtVolume(p.ml)})`,
      undo: async () => {
        await api.command(opId, { type: 'drink.delete', id: log.id });
        load();
        setToast(null);
      },
    });
  };

  if (!d) {
    if (error) {
      return (
        <div className="screen">
          <main className="page" style={{ paddingTop: 48 }}>
            <div className="card">
              <strong className="card-title">Impossible de charger tes données</strong>
              <p className="muted" style={{ fontSize: 14 }}>{error}</p>
              <button className="btn primary" onClick={load}>Réessayer</button>
            </div>
          </main>
        </div>
      );
    }
    return <div className="screen" aria-busy="true" />;
  }

  const dateLabel = new Date(`${d.date}T12:00:00`).toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' });
  const staleDays = Math.floor(d.sync.hoursSince / 24);

  const render = (id: WidgetId) => {
    switch (id) {
      case 'scores':
        return <ScoresWidget key={id} d={d} onOpen={onOpenScore} />;
      case 'checkin':
        return <CheckInCard key={id} d={d} onStart={setCheckMood} />;
      case 'glucose':
        return <GlucoseWidget key={id} d={d} />;
      case 'sleep':
        return <SleepWidget key={id} d={d} />;
      case 'protein':
        return <ProteinWidget key={id} d={d} />;
      case 'intake':
        return <IntakeWidget key={id} d={d} bump={bump} />;
      case 'events':
        return <EventsWidget key={id} d={d} />;
      case 'calendar':
        return <CalendarWidget key={id} d={d} icsUrl={() => api.icsUrl(opId)} />;
    }
  };

  return (
    <div className="screen">
      <main className="page">
        <header className="topbar">
          <div className="hello">
            <small>{dateLabel}</small>
          </div>
          <div className="chips">
            <button className="chip" onClick={() => setBadges(true)} aria-label={`Série de ${d.streak.days} jours. Voir les badges`}>
              <Flame size={16} className="streak-flame" aria-hidden />
              <span className="num">{d.streak.days}</span>
              <span style={{ opacity: 0.85 }}>j</span>
            </button>
            <button className="chip icon" onClick={() => setCustomize(true)} aria-label="Personnaliser les modules">
              <SlidersHorizontal size={16} aria-hidden />
            </button>
            <button className="chip icon me" onClick={onSwitchProfile} aria-label="Changer de profil (démo)">
              {(d.operator.callsign ?? d.operator.firstName).slice(0, 2)}
            </button>
          </div>
        </header>
        <h1 className="greet">Bonjour {d.operator.firstName}</h1>
        <p className="w-sub" style={{ margin: '-6px 0 10px' }}>Objectif : {d.goal.label}</p>

        <div className="statusline">
          <span className="pill">
            <Watch size={13} aria-hidden />
            {d.sync.lastWatchSync ? `Sync ${timeAgo(d.sync.lastWatchSync)}` : d.sync.devices.some((x) => x.kind === 'watch') ? 'En attente de la première synchro' : 'Aucune montre'}
          </span>
          {d.streak.days === 0 && (
            <span className="pill">
              <Sparkles size={13} aria-hidden /> Nouvelle série à lancer aujourd'hui
            </span>
          )}
        </div>

        {d.reminders.length > 0 && (
          <section className="widget" aria-label="Rappels">
            <div className="w-head">
              <span className="w-title"><Bell size={16} aria-hidden /> Rappels</span>
              <span className="w-sub">{d.reminders.length} aujourd'hui</span>
            </div>
            {d.reminders.map((r) => (
              <button
                key={r.id}
                className="reminder"
                onClick={() => {
                  if (r.action === 'drink') setDrinkOpen(true);
                  else if (r.action === 'meal') onPhoto();
                  else if (r.action === 'recup') onTab('recup');
                  else if (r.action === 'agenda') onTab('agenda');
                  else if (r.action === 'checkin') document.querySelector('[aria-label="Ressenti après la séance"]')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                }}
              >
                <span className="ic"><Bell size={15} aria-hidden /></span>
                <span>
                  <span className="t" style={{ display: 'block' }}>{r.title}</span>
                  <span className="s">{r.body}</span>
                </span>
              </button>
            ))}
          </section>
        )}

        {d.sync.stale && (
          <div className="note" role="status">
            <span className="ico" aria-hidden><RefreshCw size={15} /></span>
            <div>
              <strong>Ta montre ne s'est pas synchronisée depuis {staleDays >= 1 ? `${staleDays} jour${staleDays > 1 ? 's' : ''}` : 'hier'}.</strong>
              <br />
              Ouvre l'app de ta montre, ça repart tout seul. En attendant, tes scores utilisent les dernières données reçues.
            </div>
          </div>
        )}

        {d.calibration?.inProgress && (
          <div className="calib" role="status">
            <Watch size={22} aria-hidden />
            <div style={{ flex: 1 }}>
              <strong>Calibration en cours : jour {d.calibration.day}/{d.calibration.total}</strong>
              <div>{d.calibration.deviceLabel} apprend ta ligne de base. Sommeil et Forme sont provisoires.</div>
              <div className="calib-dots" aria-hidden>
                {Array.from({ length: d.calibration.total }, (_, i) => <i key={i} className={i < d.calibration!.day ? 'on' : ''} />)}
              </div>
            </div>
          </div>
        )}

        {d.layout.filter((w) => w.visible).map((w) => render(w.id))}

        <button className="btn soft" style={{ width: '100%', marginTop: 4 }} onClick={() => setCustomize(true)}>
          <SlidersHorizontal size={16} aria-hidden /> Personnaliser mes modules
        </button>
      </main>

      <div className="dock">
        <div className="dock-inner">
          <div className="quick">
            <div className="quick-pair">
              <button className={`btn light quick-sm ${bump ? 'bump' : ''}`} onClick={() => { haptic(8); setDrinkOpen(true); }} aria-label="Ajouter une boisson">
                <GlassWater size={18} aria-hidden /> Boisson
              </button>
              <button className="btn light quick-sm" onClick={() => { haptic(10); onPhoto(); }} aria-label="Photo repas">
                <Camera size={18} aria-hidden /> Repas
              </button>
            </div>
            <button className="btn primary-fill" onClick={() => { haptic(10); setSessionOpen(true); }}>
              <Dumbbell size={18} aria-hidden /> Ajouter une séance
            </button>
          </div>
          <BottomNav tab="home" onTab={onTab} />
        </div>
      </div>

      {toast && (
        <div className="toast" role="status">
          {toast.text}
          {toast.undo && <button onClick={toast.undo}>Annuler</button>}
        </div>
      )}

      <PainSheet
        open={checkMood !== null}
        mood={checkMood}
        title="Une douleur ?"
        lead={d.pendingSession ? `Après « ${d.pendingSession.label} ». Touche une zone puis l’intensité, ou valide directement.` : 'Touche une zone puis l’intensité.'}
        allowNone
        onClose={() => setCheckMood(null)}
        onSubmit={async (pains, noPain) => {
          await api.command(opId, { type: 'checkin.submit', activityId: d.pendingSession?.activityId, mood: checkMood ?? undefined, pains, noPain });
          setCheckMood(null);
          await load();
          setToast({ text: 'Ressenti enregistré' });
        }}
      />
      <NewSessionSheet
        open={sessionOpen}
        onClose={() => setSessionOpen(false)}
        onSave={async (cmd) => {
          await api.command(opId, cmd);
          setSessionOpen(false);
          await load();
          setToast({ text: 'Séance ajoutée' });
        }}
      />
      <DrinkSheet
        open={drinkOpen}
        drinks={d.drinks}
        onClose={() => setDrinkOpen(false)}
        onDrink={addDrink}
        onSavePresets={async (presets) => {
          await api.command(opId, { type: 'drinks.setPresets', presets });
          await load();
        }}
      />
      <CustomizeSheet
        open={customize}
        layout={d.layout}
        onClose={() => setCustomize(false)}
        onSave={async (l: WidgetPref[]) => {
          await api.command(opId, { type: 'layout.set', layout: l });
          setCustomize(false);
          await load();
        }}
      />
      <Sheet open={badges} onClose={() => setBadges(false)} label="Série et badges">
        <h2>Série & badges</h2>
        <p className="lead">
          Série actuelle <strong>{d.streak.days} j</strong> · record {d.streak.best} j. Chaque jour où ta montre synchronise, où tu notes un ressenti, un repas, une boisson ou un exercice compte.
        </p>
        <div style={{ display: 'grid', gap: 8 }}>
          {d.badges.map((b) => {
            const Icon = BADGE_ICON[b.icon] ?? Award;
            return (
              <div key={b.id} className="card-soft" style={{ display: 'grid', gridTemplateColumns: '44px 1fr auto', gap: 12, alignItems: 'center', marginBottom: 0, opacity: b.earnedAt ? 1 : 0.85 }}>
                <span style={{ width: 44, height: 44, borderRadius: '50%', display: 'grid', placeItems: 'center', background: b.earnedAt ? 'var(--primary)' : 'var(--track)', color: b.earnedAt ? '#fff' : 'var(--ink-2)' }}>
                  <Icon size={20} aria-hidden />
                </span>
                <div>
                  <div style={{ fontWeight: 600 }}>{b.label}</div>
                  {b.progress !== undefined && (
                    <div className="impact" style={{ marginTop: 6 }}>
                      <span style={{ left: 0, width: `${b.progress * 100}%`, background: 'var(--primary)' }} />
                    </div>
                  )}
                </div>
                <span style={{ fontSize: 12, color: 'var(--ink-2)' }}>{b.earnedAt ? 'Obtenu' : `${Math.round((b.progress ?? 0) * 100)} %`}</span>
              </div>
            );
          })}
        </div>
      </Sheet>
    </div>
  );
}
