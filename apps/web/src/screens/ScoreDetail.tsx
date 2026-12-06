import { ChevronLeft } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Bar, BarChart, Cell, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { ScoreKey } from '@gix/core';
import { CONF_LABEL } from '../components/Confidence';
import { ScoreRing } from '../components/ScoreRing';
import { originLabel, Source } from '../components/Source';
import type { Api, ScoreDetail as Detail } from '../lib/api';
import { C, SCORE_STOPS, scoreColor, scoreZone } from '../lib/theme';
import { HistoryDouleur, HistoryForme, HistoryNutrition, HistorySommeil } from './History';

/** Détail d'un score : 30 jours, facteurs qui font monter/baisser, explication simple. Les notes suivent le dégradé vert → jaune → orange → rouge. */
export function ScoreDetail({
  api,
  opId,
  scoreKey,
  onBack,
  rev,
  onChanged,
  onAddMeal,
  onAddDrink,
  backLabel = 'Tableau de bord',
  embedded,
}: {
  api: Api;
  opId: string;
  scoreKey: ScoreKey;
  onBack: () => void;
  rev: number;
  onChanged: () => void;
  onAddMeal?: () => void;
  onAddDrink?: () => void;
  backLabel?: string;
  embedded?: boolean;
}) {
  const [d, setD] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [local, setLocal] = useState(0);
  useEffect(() => {
    setError(null);
    api
      .score(opId, scoreKey)
      .then((res) => {
        setError(null);
        setD(res);
      })
      .catch((e) => {
        setD(null);
        setError((e as Error).message || 'Impossible de charger ce score');
      });
  }, [api, opId, scoreKey, rev, local]);
  const changed = () => {
    setLocal((x) => x + 1);
    onChanged();
  };
  const histProps = { api, opId, rev: rev + local, onChanged: changed, onAddMeal, onAddDrink };

  if (error) {
    return (
      <div className={embedded ? '' : 'screen sub'}>
        <div className={embedded ? '' : 'page'}>
          {!embedded && (
            <button className="back" onClick={onBack}>
              <ChevronLeft size={20} aria-hidden /> {backLabel}
            </button>
          )}
          <div className="card">
            <strong className="card-title">Accès indisponible</strong>
            <p className="muted" style={{ fontSize: 14 }}>{error}</p>
            <button className="btn sm secondary" onClick={() => setLocal((x) => x + 1)}>Réessayer</button>
          </div>
        </div>
      </div>
    );
  }
  if (!d) return <div className={embedded ? '' : 'screen sub'} aria-busy="true" />;
  const t = d.today;
  const data = d.history.map((h) => ({ date: h.date, v: h.value, label: new Date(`${h.date}T12:00:00`).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' }) }));
  const vals = d.history.map((h) => h.value).filter((v): v is number => v !== null);
  const avg = vals.length ? Math.round(vals.reduce((a, b) => a + b, 0) / vals.length) : null;
  const factors = [...t.factors].sort((a, b) => b.impact - a.impact);
  const maxImpact = Math.max(10, ...factors.map((f) => Math.abs(f.impact)));

  return (
    <div className={embedded ? '' : 'screen sub'}>
      <div className={embedded ? '' : 'page'}>
        {!embedded && <button className="back" onClick={onBack}>
          <ChevronLeft size={20} aria-hidden /> {backLabel}
        </button>}
        <h1 className="screen-title">{d.meta.label}</h1>

        <div className="card" style={{ display: 'flex', gap: 16, alignItems: 'center' }}>
          <ScoreRing value={t.value} size={116} stroke={11} provisional={t.provisional} label={d.meta.label} />
          <div>
            <div className="muted" style={{ fontSize: 13 }}>Fiabilité</div>
            <div style={{ fontSize: 22, fontWeight: 600, textTransform: 'capitalize' }}>{CONF_LABEL[t.confidence.level]}</div>
            {t.confidence.reason && <div className="muted" style={{ fontSize: 13, marginTop: 4 }}>{t.confidence.reason}</div>}
            {t.provisional && <span className="prov" style={{ display: 'inline-block', marginTop: 8 }}>Provisoire · calibration</span>}
          </div>
        </div>

        <div className="card" aria-label={t.value === null ? 'Pas de note aujourd’hui' : `Note ${t.value} sur 100, ${scoreZone(t.value)}`}>
          <div style={{ position: 'relative', height: 12, borderRadius: 6, background: `linear-gradient(90deg, ${SCORE_STOPS.map(([x, c]) => `${c} ${x}%`).join(', ')})` }}>
            {t.value !== null && (
              <span style={{ position: 'absolute', left: `${t.value}%`, top: -5, width: 22, height: 22, marginLeft: -11, borderRadius: '50%', background: scoreColor(t.value), border: '3px solid #fff', boxShadow: '0 1px 4px rgba(23,18,15,.3)' }} />
            )}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '45fr 20fr 15fr 20fr', marginTop: 8, fontSize: 12 }} className="muted">
            <span>Rouge &lt; 45</span>
            <span>Orange</span>
            <span>Jaune</span>
            <span style={{ textAlign: 'right' }}>Vert ≥ 80</span>
          </div>
        </div>

        <div className="card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
            <strong className="card-title">30 jours</strong>
            <span className="muted" style={{ fontSize: 13 }}>moyenne <strong className="num" style={{ fontSize: 18, color: C.ink }}>{avg ?? '—'}</strong></span>
          </div>
          <div style={{ height: 170, marginTop: 8, marginLeft: -12 }}>
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={data} margin={{ top: 8, right: 6, bottom: 0, left: 0 }} barCategoryGap={2}>
                <XAxis dataKey="label" tick={{ fill: C.ink3, fontSize: 11 }} axisLine={false} tickLine={false} interval={6} />
                <YAxis domain={[0, 100]} ticks={[0, 50, 100]} tick={{ fill: C.ink3, fontSize: 11 }} axisLine={false} tickLine={false} width={34} />
                <Tooltip
                  cursor={{ fill: C.ink, fillOpacity: 0.06 }}
                  content={({ active, payload }) =>
                    active && payload?.length ? (
                      <div style={{ background: C.ink, color: '#fff', padding: '6px 10px', borderRadius: 10, fontSize: 12 }}>
                        <strong>{(payload[0].payload as (typeof data)[number]).label}</strong> · {(payload[0].payload as (typeof data)[number]).v ?? '—'}
                      </div>
                    ) : null
                  }
                />
                <Bar dataKey="v" radius={[4, 4, 0, 0]} isAnimationActive animationDuration={900}>
                  {data.map((p) => (
                    <Cell key={p.date} fill={p.v === null ? 'transparent' : scoreColor(p.v)} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
          {d.history.some((h) => h.value === null) && <p className="muted" style={{ fontSize: 12, margin: '6px 0 0' }}>Les jours vides = pas de donnée (affichés « — », jamais 0).</p>}
        </div>

        <div className="card">
          <strong className="card-title">Ce qui joue aujourd'hui</strong>
          <div style={{ marginTop: 8 }}>
            {factors.map((f) => (
              <div className="factor" key={f.id}>
                <div>
                  <div className="fl">
                    <Source origin={f.origin} /> {f.label}
                    <span className="muted" style={{ fontSize: 11, fontWeight: 500 }}>· {Math.round(f.weight * 100)} %</span>
                  </div>
                  <div className="fh">{f.hint}</div>
                </div>
                <div>
                  <div className="impact" aria-hidden>
                    <i className="mid" />
                    {f.value !== null && (
                      <span
                        style={{
                          left: f.impact >= 0 ? '50%' : `${50 - (50 * Math.abs(f.impact)) / maxImpact}%`,
                          width: `${(50 * Math.abs(f.impact)) / maxImpact}%`,
                          background: f.impact >= 0 ? C.primary : '#C0443C',
                        }}
                      />
                    )}
                  </div>
                  <div className="impact-val" aria-label={f.value === null ? 'Donnée manquante' : `${f.impact >= 0 ? 'fait monter' : 'fait baisser'} de ${Math.abs(f.impact)} points`}>
                    {f.value === null ? '—' : `${f.impact >= 0 ? '+' : '−'}${Math.abs(f.impact).toFixed(0)}`}
                  </div>
                </div>
              </div>
            ))}
          </div>
          <p className="muted" style={{ fontSize: 12, margin: '10px 0 0' }}>
            Barre verte = fait monter le score, barre rouge = le fait baisser. Icônes : {originLabel('auto')}, {originLabel('estimated')}, {originLabel('manual')}.
          </p>
        </div>

        {scoreKey === 'forme' && <HistoryForme {...histProps} />}
        {scoreKey === 'sommeil' && <HistorySommeil {...histProps} />}
        {scoreKey === 'douleur' && <HistoryDouleur {...histProps} />}
        {scoreKey === 'nutrition' && <HistoryNutrition {...histProps} />}

        <div className="card">
          <strong className="card-title">Comment c'est calculé</strong>
          <p className="muted" style={{ fontSize: 14, lineHeight: 1.55, margin: '8px 0 0' }}>{d.meta.explain}</p>
          <p className="muted" style={{ fontSize: 14, lineHeight: 1.55, margin: '8px 0 0' }}>
            S'il manque des données, le score se calcule avec ce qui est disponible et la fiabilité baisse. Sans assez de données, on affiche « — ».
          </p>
        </div>
      </div>
    </div>
  );
}
