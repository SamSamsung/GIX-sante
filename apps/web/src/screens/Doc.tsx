/**
 * Espace Doc (pensé pour ordinateur, utilisable sur téléphone).
 * Mêmes données que l'opérateur, synchronisées : tout ce que le Doc ajoute ou corrige apparaît chez
 * l'opérateur (badge « Doc » / « Modifié par le staff »), et inversement. Chaque action est tracée.
 */
import { AlertTriangle, ChevronLeft, LogOut, Pencil, RefreshCw, Search, ShieldOff } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { EXERCISES, GOALS, SCORE_META, ZONE_LABELS, type Alert, type BodyZone, type ScoreKey } from '@gix/core';
import { Field, fromLocalInput, Stepper, toLocalInput } from '../components/Form';
import { Sheet } from '../components/Sheet';
import type { Api, AuditRow, DemoUser, DocRevokedRow, DocRow, ProfileView, Recovery } from '../lib/api';
import { syncLinked, useAutoSync } from '../lib/sync';
import { scoreColor } from '../lib/theme';
import { fmtHm, setThemeColor, timeAgo } from '../lib/ui';
import { PainSheet } from '../widgets/CheckIn';
import { Reference } from './Reference';
import { ScoreDetail } from './ScoreDetail';

const LVL: Record<string, string> = { act: 'À traiter', watch: 'À surveiller', info: 'Info' };
const KEYS: ScoreKey[] = ['sante', 'forme', 'sommeil', 'douleur', 'nutrition'];
type DocFilter = 'all' | 'act' | 'watch' | 'injured';

function ScorePill({ v, k }: { v: number | null; k?: ScoreKey }) {
  return (
    <span className="score-pill" title={k ? SCORE_META[k].label : undefined} style={{ background: v === null ? '#c9d1cd' : scoreColor(v) }} aria-label={v === null ? 'pas de donnée' : `${v} sur 100`}>
      {v ?? '—'}
    </span>
  );
}

export function DocSpace({ api, me, rev, onLogout }: { api: Api; me: DemoUser; rev: number; onLogout: () => void }) {
  const [rows, setRows] = useState<DocRow[] | null>(null);
  const [revoked, setRevoked] = useState<DocRevokedRow[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tab, setTab] = useState<'ops' | 'ref' | 'audit'>('ops');
  const [audit, setAudit] = useState<AuditRow[]>([]);
  const [open, setOpen] = useState<DocRow | null>(null);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<DocFilter>('all');
  const [local, setLocal] = useState(0);

  useEffect(() => {
    setThemeColor('#F5F7F5');
    api
      .docOverview()
      .then((r) => {
        setLoadError(null);
        setRows(r);
        const match = location.pathname.match(/^\/doc\/op\/([^/]+)$/);
        setOpen((o) => {
          if (o) return r.find((x) => x.operator.id === o.operator.id) ?? null;
          if (match) return r.find((x) => x.operator.id === decodeURIComponent(match[1])) ?? null;
          return null;
        });
      })
      .catch((e) => setLoadError((e as Error).message || 'Impossible de charger les opérateurs'));
    api.docRevoked().then(setRevoked).catch(() => undefined);
    api.myAudit().then(setAudit).catch(() => undefined);
  }, [api, rev, local]);

  useEffect(() => {
    const onPop = () => {
      const match = location.pathname.match(/^\/doc\/op\/([^/]+)$/);
      if (!match) setOpen(null);
      else if (rows) setOpen(rows.find((x) => x.operator.id === decodeURIComponent(match[1])) ?? null);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [rows]);

  // Opérateurs avec une montre connectée pour de vrai : synchro à l'ouverture de l'espace Doc
  const opIds = rows?.map((r) => r.operator.id).join(',') ?? '';
  useEffect(() => {
    if (!opIds) return;
    for (const id of opIds.split(',')) syncLinked(api, id).then((ok) => ok && setLocal((x) => x + 1));
  }, [api, opIds]);

  const filteredRows = useMemo(() => {
    if (!rows) return null;
    const q = query.trim().toLowerCase();
    return rows.filter((r) => {
      if (filter === 'act' && r.level !== 'act') return false;
      if (filter === 'watch' && r.level !== 'watch' && r.level !== 'act') return false;
      if (filter === 'injured' && !r.injury) return false;
      if (q) {
        const hay = `${r.operator.firstName} ${r.operator.lastName} ${r.operator.callsign ?? ''} ${r.injury?.label ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [rows, query, filter]);

  const openOperator = (r: DocRow) => {
    setOpen(r);
    try {
      if (location.protocol !== 'file:') history.pushState(null, '', `/doc/op/${encodeURIComponent(r.operator.id)}`);
    } catch {
      /* ignore */
    }
    if (r.unread > 0) {
      void api.command(r.operator.id, { type: 'doc.markSeen' }).then(() => setLocal((x) => x + 1)).catch(() => undefined);
    }
  };
  const closeOperator = () => {
    setOpen(null);
    try {
      if (location.protocol !== 'file:') history.pushState(null, '', '/doc');
    } catch {
      /* ignore */
    }
  };

  if (open) return <DocOperator api={api} row={open} rev={rev + local} onBack={closeOperator} onChanged={() => setLocal((x) => x + 1)} />;

  return (
    <div className="screen">
      <main className="doc">
        <div className="doc-head">
          <div>
            <div className="w-sub">Espace Doc</div>
            <h1 className="screen-title" style={{ margin: 0 }}>Dr {me.firstName} {me.lastName}</h1>
          </div>
          <button className="btn sm secondary" onClick={onLogout}><LogOut size={15} aria-hidden /> Changer de profil</button>
        </div>
        <div className="tabs" role="tablist" style={{ maxWidth: 560 }}>
          <button role="tab" aria-selected={tab === 'ops'} className={tab === 'ops' ? 'on' : ''} onClick={() => setTab('ops')}>Opérateurs</button>
          <button role="tab" aria-selected={tab === 'ref'} className={tab === 'ref' ? 'on' : ''} onClick={() => setTab('ref')}>Référentiel capteurs</button>
          <button role="tab" aria-selected={tab === 'audit'} className={tab === 'audit' ? 'on' : ''} onClick={() => setTab('audit')}>Mes actions</button>
        </div>
        {tab === 'ref' && <Reference api={api} rev={rev + local} onChanged={() => setLocal((x) => x + 1)} />}

        {tab === 'ops' && (
          <>
            <div className="card scroll-x">
              <p className="w-sub" style={{ marginTop: 0, display: 'flex', gap: 6, alignItems: 'center' }}>
                <RefreshCw size={13} aria-hidden /> Triés par niveau d'alerte · synchronisés avec les téléphones des opérateurs
              </p>

              {/* Recherche & filtres */}
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', marginBottom: 12 }}>
                <div style={{ position: 'relative', flex: '1 1 200px', maxWidth: 320 }}>
                  <Search size={15} aria-hidden style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--ink-3)' }} />
                  <input
                    className="input"
                    style={{ paddingLeft: 32, height: 36 }}
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Rechercher un opérateur…"
                    aria-label="Rechercher un opérateur"
                  />
                </div>
                <div className="chips-row" style={{ margin: 0 }}>
                  {(
                    [
                      ['all', `Tous (${rows?.length ?? 0})`],
                      ['act', 'À traiter'],
                      ['watch', 'Alertes'],
                      ['injured', 'Blessés'],
                    ] as const
                  ).map(([id, label]) => (
                    <button key={id} type="button" className={`chip-btn ${filter === id ? 'on' : ''}`} onClick={() => setFilter(id)}>
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {loadError ? (
                <div>
                  <p className="muted" style={{ fontSize: 14 }}>{loadError}</p>
                  <button className="btn sm secondary" onClick={() => setLocal((x) => x + 1)}>Réessayer</button>
                </div>
              ) : !filteredRows ? (
                <span className="spinner" aria-label="Chargement" />
              ) : filteredRows.length === 0 ? (
                <p className="w-sub">Aucun opérateur ne correspond à ce filtre.</p>
              ) : (
                <table className="doc-table">
                  <thead>
                    <tr>
                      <th>Opérateur</th>
                      <th>Alerte</th>
                      {KEYS.map((k) => <th key={k} className={k === 'sante' ? '' : 'hide-sm'}>{SCORE_META[k].label}</th>)}
                      <th className="hide-sm">Synchro</th>
                      <th className="hide-sm">Récupération</th>
                      <th className="hide-sm">Prochain RDV</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredRows.map((r) => (
                      <tr key={r.operator.id} className="row" onClick={() => openOperator(r)} tabIndex={0} onKeyDown={(e) => e.key === 'Enter' && openOperator(r)}>
                        <td>
                          <strong>{r.operator.firstName} {r.operator.lastName}</strong>
                          {r.unread > 0 && <span className="new-badge" style={{ marginLeft: 6 }}>Nouveau · {r.unread}</span>}
                        </td>
                        <td>
                          {r.level ? <span className={`lvl ${r.level}`}>{LVL[r.level]} · {r.alerts.length}</span> : <span className="lvl ok">RAS</span>}
                          {r.alerts[0] && <div className="w-sub" style={{ marginTop: 4 }}>{r.alerts[0].title}</div>}
                        </td>
                        {KEYS.map((k) => <td key={k} className={k === 'sante' ? '' : 'hide-sm'}><ScorePill v={(r.scores as Record<string, { value: number | null }>)[k]?.value ?? null} /></td>)}
                        <td className="hide-sm">{r.lastSync ? timeAgo(r.lastSync) : '—'}</td>
                        <td className="hide-sm">{r.injury?.label ?? '—'}</td>
                        <td className="hide-sm">{r.nextCheckup ? new Date(r.nextCheckup.start).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' }) : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>

            {revoked.length > 0 && (
              <div className="card">
                <strong className="card-title" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <ShieldOff size={15} aria-hidden /> Partage retiré
                </strong>
                <p className="w-sub" style={{ marginTop: 4 }}>Ces opérateurs ont retiré leur accord de partage : aucune donnée de santé n’est accessible.</p>
                <ul className="audit">
                  {revoked.map((u) => (
                    <li key={u.id}>
                      <strong>{u.firstName} {u.lastName}</strong>
                      <small>Partage retiré {timeAgo(u.revokedAt)}</small>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}

        {tab === 'audit' && (
          <div className="card">
            {audit.length ? (
              <ul className="audit">
                {audit.map((a) => (
                  <li key={a.id}>
                    <strong>{a.operatorName}</strong> · {a.summary}
                    <small>{timeAgo(a.at)}</small>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="w-sub">Vos ajouts et modifications apparaîtront ici.</p>
            )}
          </div>
        )}
      </main>
    </div>
  );
}

function DocOperator({ api, row, rev, onBack, onChanged }: { api: Api; row: DocRow; rev: number; onBack: () => void; onChanged: () => void }) {
  const op = row.operator;
  const [tab, setTab] = useState<'synthese' | ScoreKey | 'journal'>('synthese');
  const [alerts, setAlerts] = useState<Alert[]>(row.alerts);
  const [journal, setJournal] = useState<AuditRow[]>([]);
  const [recovery, setRecovery] = useState<Recovery | null>(null);
  const [prof, setProf] = useState<ProfileView | null>(null);
  const [msg, setMsg] = useState('');
  const [pain, setPain] = useState(false);
  const [editPhase, setEditPhase] = useState<{ planId: string; phaseId: string; name: string; exerciseIds: string[] } | null>(null);
  const [inj, setInj] = useState<{ zone: BodyZone; label: string; severity: 1 | 2 | 3; occurredOn: string }>({ zone: 'knee_r', label: '', severity: 2, occurredOn: new Date().toISOString().slice(0, 10) });
  const [instr, setInstr] = useState('');
  useAutoSync(api, op.id, onChanged);
  const [rdv, setRdv] = useState({ kind: 'checkup' as 'checkup' | 'staff', start: toLocalInput(new Date(new Date().setHours(9, 0, 0, 0) + 2 * 86_400_000).toISOString()), duration: 30, location: 'Espace santé' });

  useEffect(() => {
    api.alerts(op.id).then(setAlerts).catch(() => undefined);
    api.operatorAudit(op.id).then(setJournal).catch(() => undefined);
    api.recovery(op.id).then(setRecovery).catch(() => setRecovery(null));
    api.profile(op.id).then(setProf).catch(() => undefined);
  }, [api, op.id, rev]);

  const run = async (cmd: Parameters<Api['command']>[1], ok: string) => {
    try {
      await api.command(op.id, cmd);
      setMsg(ok);
      onChanged();
      return true;
    } catch (e) {
      setMsg((e as Error).message);
      return false;
    }
  };

  return (
    <div className="screen">
      <main className="doc">
        <button className="back" onClick={onBack}><ChevronLeft size={20} aria-hidden /> Opérateurs</button>
        <div className="doc-head">
          <h1 className="screen-title" style={{ margin: 0 }}>{op.firstName} {op.lastName}</h1>
          <div style={{ display: 'flex', gap: 6 }}>{KEYS.map((k) => <ScorePill key={k} k={k} v={(row.scores as Record<string, { value: number | null }>)[k]?.value ?? null} />)}</div>
        </div>
        <div className="tabs" role="tablist">
          {(['synthese', 'forme', 'sommeil', 'douleur', 'nutrition', 'journal'] as const).map((t) => (
            <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>
              {t === 'synthese' ? 'Synthèse' : t === 'journal' ? 'Journal' : SCORE_META[t].label}
            </button>
          ))}
        </div>
        {msg && <p className="note" role="status" style={{ background: 'var(--primary-soft)', borderColor: 'var(--primary)' }}>{msg}</p>}

        {tab === 'synthese' && (
          <div className="doc-grid">
            <div className="card">
              <strong className="card-title">Alertes</strong>
              {alerts.length ? (
                <ul className="audit">
                  {alerts.map((a) => (
                    <li key={a.id}>
                      <span className={`lvl ${a.level}`}><AlertTriangle size={12} aria-hidden /> {LVL[a.level]}</span> <strong>{a.title}</strong>
                      <small>{a.detail}</small>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="w-sub">Aucune alerte.</p>
              )}
            </div>

            {prof && (
              <div className="card">
                <strong className="card-title">Profil & objectif</strong>
                <ul className="audit">
                  <li>{prof.profile.personal.sex === 'M' ? 'Homme' : 'Femme'} · {prof.plan.breakdown.age} ans · {prof.profile.personal.heightCm} cm · {prof.profile.personal.weightKg.toString().replace('.', ',')} kg<small>IMC {prof.plan.breakdown.bmi.toString().replace('.', ',')} · {prof.profile.personal.sessionsPerWeek} séances/semaine</small></li>
                  <li>Objectif : {GOALS[prof.profile.goal.type].label}<small>{prof.plan.targets.kcal} kcal · {prof.plan.targets.proteinG} g de protéines · sommeil {fmtHm(prof.plan.targets.sleepMin)} · {prof.plan.targets.steps.toLocaleString('fr-FR')} pas</small></li>
                </ul>
              </div>
            )}

            {recovery?.plans.filter((p) => p.injury?.status === 'active').map((plan) => (
              <div className="card" key={plan.id}>
                <strong className="card-title">Plan de retour · {plan.injury.label}</strong>
                <p className="w-sub">Allongez ou raccourcissez une phase, ou ajustez ses exercices : le calendrier de l’opérateur suit.</p>
                <ul className="audit">
                  {plan.phases.map((ph) => (
                    <li key={ph.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                      <span>
                        <strong>{ph.name}</strong> {ph.status === 'current' && <span className="lvl ok">en cours</span>}
                        <small>{new Date(`${ph.startDate}T12:00:00`).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' })} → {new Date(`${ph.targetDate}T12:00:00`).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' })} · {ph.exercises.map((e) => e.name).join(', ')}</small>
                      </span>
                      {ph.status !== 'done' && (
                        <span style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
                          <button className="btn sm secondary" aria-label={`Modifier les exercices de ${ph.name}`} onClick={() => setEditPhase({ planId: plan.id, phaseId: ph.id, name: ph.name, exerciseIds: [...ph.exerciseIds] })}><Pencil size={13} aria-hidden /></button>
                          <button className="btn sm secondary" aria-label={`Raccourcir ${ph.name} de 2 jours`} onClick={() => run({ type: 'plan.shiftPhase', planId: plan.id, phaseId: ph.id, days: -2 }, `Phase « ${ph.name} » raccourcie de 2 jours.`)}>−2 j</button>
                          <button className="btn sm secondary" aria-label={`Prolonger ${ph.name} de 2 jours`} onClick={() => run({ type: 'plan.shiftPhase', planId: plan.id, phaseId: ph.id, days: 2 }, `Phase « ${ph.name} » prolongée de 2 jours.`)}>+2 j</button>
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
                <p className="w-sub">Exercices validés sur 14 jours : {recovery.completions14.length}</p>
                <button className="btn sm danger" onClick={() => run({ type: 'injury.resolve', id: plan.injury.id }, 'Récupération clôturée.')}>Clôturer la Récupération</button>
              </div>
            ))}

            <div className="card">
              <strong className="card-title">Ajouter une blessure</strong>
              <p className="w-sub">Le Plan de retour (4 phases, exercices, jalons dans son calendrier) est généré automatiquement.</p>
              <Field label="Zone">
                <select className="input" value={inj.zone} onChange={(e) => setInj({ ...inj, zone: e.target.value as BodyZone })}>
                  {Object.entries(ZONE_LABELS).map(([z, l]) => <option key={z} value={z}>{l}</option>)}
                </select>
              </Field>
              <Field label="Intitulé">
                <input className="input" value={inj.label} maxLength={80} placeholder={`Blessure ${ZONE_LABELS[inj.zone].toLowerCase()}`} onChange={(e) => setInj({ ...inj, label: e.target.value })} />
              </Field>
              <Field label="Sévérité">
                <div className="chips-row">
                  {([1, 2, 3] as const).map((s) => (
                    <button key={s} type="button" className={`chip-btn ${inj.severity === s ? 'on' : ''}`} onClick={() => setInj({ ...inj, severity: s })}>
                      {s === 1 ? 'Légère' : s === 2 ? 'Modérée' : 'Sévère'}
                    </button>
                  ))}
                </div>
              </Field>
              <Field label="Date">
                <input className="input" type="date" value={inj.occurredOn} onChange={(e) => setInj({ ...inj, occurredOn: e.target.value })} />
              </Field>
              <button className="btn primary" onClick={() => run({ type: 'injury.add', ...inj }, 'Blessure ajoutée, Plan de retour généré et ajouté à son calendrier.')}>Ajouter et générer le Plan de retour</button>
            </div>

            <div className="card">
              <strong className="card-title">Consigne</strong>
              <Field label="Texte visible dans son historique">
                <textarea className="input" value={instr} maxLength={140} onChange={(e) => setInstr(e.target.value)} placeholder="Ex. Pas de course avant la phase Renforcer" />
              </Field>
              <button className="btn primary" disabled={!instr.trim()} onClick={async () => (await run({ type: 'event.add', kind: 'instruction', title: instr }, 'Consigne envoyée.')) && setInstr('')}>Envoyer la consigne</button>
            </div>

            <div className="card">
              <strong className="card-title">Rendez-vous</strong>
              <div className="chips-row" style={{ margin: '10px 0' }}>
                {(['checkup', 'staff'] as const).map((k) => (
                  <button key={k} type="button" className={`chip-btn ${rdv.kind === k ? 'on' : ''}`} onClick={() => setRdv({ ...rdv, kind: k })}>
                    {k === 'checkup' ? 'Check-up' : 'Séance staff'}
                  </button>
                ))}
              </div>
              <Field label="Date et heure">
                <input className="input" type="datetime-local" value={rdv.start} onChange={(e) => setRdv({ ...rdv, start: e.target.value })} />
              </Field>
              <Field label="Durée">
                <Stepper label="Durée" value={rdv.duration} step={15} min={15} max={180} unit="min" onChange={(duration) => setRdv({ ...rdv, duration })} />
              </Field>
              <button className="btn primary" onClick={() => run({ type: 'calendar.add', kind: rdv.kind, title: rdv.kind === 'checkup' ? 'Check-up' : 'Séance staff', start: fromLocalInput(rdv.start), durationMin: rdv.duration, location: rdv.location }, 'Rendez-vous ajouté à son calendrier (rappel la veille et 1 h avant).')}>
                Programmer
              </button>
            </div>

            <div className="card">
              <strong className="card-title">Douleur</strong>
              <p className="w-sub">Signalée en consultation : elle apparaît dans son onglet Douleur avec la mention « staff ».</p>
              <button className="btn secondary" onClick={() => setPain(true)}>Ajouter une douleur</button>
            </div>
          </div>
        )}

        {(tab === 'forme' || tab === 'sommeil' || tab === 'douleur' || tab === 'nutrition') && (
          <ScoreDetail api={api} opId={op.id} scoreKey={tab} rev={rev} onChanged={onChanged} onBack={() => setTab('synthese')} embedded />
        )}

        {tab === 'journal' && (
          <div className="card">
            <p className="w-sub" style={{ marginTop: 0 }}>Toutes les actions sur ses données, par lui et par le staff.</p>
            <ul className="audit">
              {journal.map((a) => (
                <li key={a.id}>
                  {a.summary}
                  <small>{a.actorName} · {timeAgo(a.at)}</small>
                </li>
              ))}
            </ul>
          </div>
        )}
      </main>
      <PainSheet
        open={pain}
        title="Ajouter une douleur"
        lead={`Pour ${op.firstName}. Touche la zone puis l’intensité.`}
        onClose={() => setPain(false)}
        onSubmit={async (pains) => {
          if (await run({ type: 'pain.add', pains }, 'Douleur ajoutée.')) setPain(false);
        }}
      />
      <Sheet open={!!editPhase} onClose={() => setEditPhase(null)} label="Modifier les exercices de la phase">
        {editPhase && (
          <>
            <h2>Exercices · {editPhase.name}</h2>
            <p className="lead">Choisissez les exercices prescrits pour cette phase du Plan de retour.</p>
            <div className="chips-row" style={{ marginBottom: 14 }}>
              {EXERCISES.map((ex) => {
                const on = editPhase.exerciseIds.includes(ex.id);
                return (
                  <button
                    key={ex.id}
                    type="button"
                    className={`chip-btn ${on ? 'on' : ''}`}
                    onClick={() =>
                      setEditPhase({
                        ...editPhase,
                        exerciseIds: on ? editPhase.exerciseIds.filter((x) => x !== ex.id) : [...editPhase.exerciseIds, ex.id],
                      })
                    }
                  >
                    {ex.name}
                  </button>
                );
              })}
            </div>
            <button
              className="btn primary"
              disabled={!editPhase.exerciseIds.length}
              onClick={async () => {
                if (await run({ type: 'plan.setPhaseExercises', planId: editPhase.planId, phaseId: editPhase.phaseId, exerciseIds: editPhase.exerciseIds }, `Exercices de la phase « ${editPhase.name} » mis à jour.`)) {
                  setEditPhase(null);
                }
              }}
            >
              Enregistrer ({editPhase.exerciseIds.length})
            </button>
          </>
        )}
      </Sheet>
    </div>
  );
}
