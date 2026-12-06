import { Camera, Check, ChevronLeft, History as HistoryIcon, ImagePlus, Plus, Sparkles, Trash2, Type } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { FOOD_DB, mealItemView, mealTotals, type Meal, type MealItemInput, type RecognizedItem } from '@gix/core';
import { Field, Stepper } from '../components/Form';
import { compressImage, type Api } from '../lib/api';
import { haptic } from '../lib/ui';

type Step = 'capture' | 'analyzing' | 'review' | 'computing' | 'done' | 'error';

/**
 * Photo repas en 2 étapes :
 *  1. Reconnaissance du plat et des quantités (IA serveur) → l'opérateur corrige si besoin.
 *  2. Après confirmation : calcul des macros (IA serveur) → ajout à l'historique → macros acquises.
 * Sans photo, l'opérateur peut décrire le plat (« riz poulet 200 g »), réutiliser un repas récent en 1 tap ou piocher dans une liste.
 */
export function MealFlow({ api, opId, onClose, onSaved }: { api: Api; opId: string; onClose: () => void; onSaved: () => void }) {
  const [step, setStep] = useState<Step>('capture');
  const [preview, setPreview] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [dish, setDish] = useState('');
  const [items, setItems] = useState<RecognizedItem[]>([]);
  const [recentMeals, setRecentMeals] = useState<Meal[]>([]);
  const [result, setResult] = useState<{ items: MealItemInput[]; analyzer: string; note?: string } | null>(null);
  const [source, setSource] = useState<'photo' | 'manual'>('photo');
  const [note, setNote] = useState<string | undefined>();
  const [error, setError] = useState('');
  const camera = useRef<HTMLInputElement>(null);
  const gallery = useRef<HTMLInputElement>(null);

  useEffect(() => {
    api
      .history(opId, 'nutrition')
      .then((h) => {
        const seen = new Set<string>();
        const list: Meal[] = [];
        for (const day of h.days) {
          for (const m of day.meals) {
            const key = `${m.label.toLowerCase()}|${m.items.map((i) => i.name).join(',')}`;
            if (seen.has(key) || !m.items.length) continue;
            seen.add(key);
            list.push(m);
            if (list.length >= 6) break;
          }
          if (list.length >= 6) break;
        }
        setRecentMeals(list);
      })
      .catch(() => undefined);
  }, [api, opId]);

  const relogMeal = async (m: Meal) => {
    haptic([10, 30, 14]);
    setStep('computing');
    try {
      const mealItems = m.items.filter((i) => !i.removed).map(mealItemView);
      const emoji = 'emoji' in m.photo ? m.photo.emoji : mealItems[0]?.emoji;
      await api.command(opId, { type: 'meal.add', label: m.label, items: mealItems, source: 'manual', analyzer: 'database', emoji });
      setDish(m.label);
      setResult({ items: mealItems, analyzer: 'database', note: 'Repas récent ajouté en un tap.' });
      setStep('done');
      onSaved();
    } catch (e) {
      setError((e as Error).message);
      setStep('error');
    }
  };

  const recognize = async (input: Parameters<Api['recognizeMeal']>[0]) => {
    setStep('analyzing');
    try {
      const r = await api.recognizeMeal(input);
      setDish(r.dish);
      setItems(r.items);
      setNote(r.analyzer === 'mock' ? r.note : r.note || undefined);
      setStep('review');
    } catch (e) {
      setError((e as Error).message);
      setStep('error');
    }
  };

  const onFile = async (f?: File | null) => {
    if (!f) return;
    setSource('photo');
    const img = await compressImage(f);
    setPreview(img.preview);
    recognize({ image: { data: img.data, mediaType: img.mediaType } });
  };

  const confirm = async () => {
    haptic([10, 30, 14]);
    setStep('computing');
    try {
      const n = await api.mealNutrition({ dish, items: items.filter((i) => i.grams > 0 && i.name.trim()) });
      await api.command(opId, { type: 'meal.add', label: dish, items: n.items, source, analyzer: n.analyzer, emoji: items[0]?.emoji });
      setResult(n);
      setStep('done');
      onSaved();
    } catch (e) {
      setError((e as Error).message);
      setStep('error');
    }
  };

  const patch = (i: number, p: Partial<RecognizedItem>) => setItems(items.map((x, k) => (k === i ? { ...x, ...p } : x)));
  const totals = result?.items.reduce((a, i) => ({ p: a.p + i.proteinG, c: a.c + i.carbsG, f: a.f + i.fatG, k: a.k + i.kcal }), { p: 0, c: 0, f: 0, k: 0 });

  return (
    <div className="overlay" role="dialog" aria-modal="true" aria-label="Ajouter un repas">
      <div className="page" style={{ paddingBottom: 40 }}>
        <button className="back" onClick={onClose}>
          <ChevronLeft size={20} aria-hidden /> Retour
        </button>
        <h1 className="screen-title">Ajouter un repas</h1>

        {step === 'capture' && (
          <>
            <input ref={camera} type="file" accept="image/*" capture="environment" hidden onChange={(e) => onFile(e.target.files?.[0])} />
            <input ref={gallery} type="file" accept="image/*" hidden onChange={(e) => onFile(e.target.files?.[0])} />
            <button className="btn primary" style={{ height: 64, fontSize: 17, marginBottom: 10 }} onClick={() => camera.current?.click()}>
              <Camera size={22} aria-hidden /> Prendre une photo
            </button>
            <button className="btn secondary" style={{ width: '100%', marginBottom: 16 }} onClick={() => gallery.current?.click()}>
              <ImagePlus size={18} aria-hidden /> Choisir une photo
            </button>

            {recentMeals.length > 0 && (
              <div className="card">
                <strong className="card-title" style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8 }}>
                  <HistoryIcon size={16} aria-hidden /> Repas récents (1 tap)
                </strong>
                <div style={{ display: 'grid', gap: 6 }}>
                  {recentMeals.map((m) => {
                    const tot = mealTotals([m]);
                    const emoji = 'emoji' in m.photo ? m.photo.emoji : '🍽️';
                    return (
                      <button key={m.id} type="button" className="hist-row" onClick={() => relogMeal(m)}>
                        <span>
                          <span className="t">{emoji} {m.label}</span>
                          <span className="s">{m.items.map((i) => i.name).slice(0, 3).join(', ')}</span>
                        </span>
                        <span className="v">{tot.kcal} kcal</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="card">
              <strong className="card-title" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <Type size={16} aria-hidden /> Ou décris ton plat
              </strong>
              <Field label="Plat et quantités (facultatif)" hint="Ex. « riz 200 g, poulet 150 g, brocolis »">
                <input className="input" value={text} maxLength={200} onChange={(e) => setText(e.target.value)} placeholder="riz, poulet, brocolis" />
              </Field>
              <button
                className="btn primary"
                disabled={!text.trim()}
                onClick={() => {
                  setSource('manual');
                  setPreview(null);
                  recognize({ text });
                }}
              >
                Analyser
              </button>
              <p className="w-sub" style={{ margin: '12px 0 6px' }}>Ou pioche :</p>
              <div className="chips-row">
                {Object.values(FOOD_DB).slice(0, 16).map((f) => (
                  <button
                    key={f.name}
                    className="chip-btn"
                    onClick={() => {
                      setSource('manual');
                      setPreview(null);
                      setDish(f.name);
                      setItems([...items, { name: f.name, emoji: f.emoji, grams: 150 }]);
                      setNote(undefined);
                      setStep('review');
                    }}
                  >
                    {f.emoji} {f.name}
                  </button>
                ))}
              </div>
            </div>
          </>
        )}

        {(step === 'analyzing' || step === 'computing') && (
          <div className="card" style={{ display: 'grid', justifyItems: 'center', gap: 12, padding: 28, textAlign: 'center' }}>
            {preview && <img className="meal-photo" src={preview} alt="Photo du repas" />}
            <span className="spinner" aria-hidden />
            <strong>{step === 'analyzing' ? 'Étape 1/2 · Reconnaissance du plat et des quantités…' : 'Étape 2/2 · Calcul des apports…'}</strong>
            <span className="w-sub">Analyse IA en cours</span>
          </div>
        )}

        {step === 'review' && (
          <>
            {preview && <img className="meal-photo" src={preview} alt="Photo du repas" />}
            <div className="card">
              <p className="w-sub" style={{ margin: '0 0 8px' }}>Étape 1/2 · Vérifie le plat et les quantités, corrige si besoin.</p>
              <Field label="Plat">
                <input className="input" value={dish} maxLength={80} onChange={(e) => setDish(e.target.value)} />
              </Field>
              {items.map((it, i) => (
                <div className="item-row" key={i}>
                  <input className="input" value={it.name} maxLength={60} aria-label="Aliment" onChange={(e) => patch(i, { name: e.target.value })} />
                  <Stepper label={`Quantité ${it.name}`} value={it.grams} step={it.grams >= 100 ? 25 : 10} min={5} max={2000} unit="g" onChange={(grams) => patch(i, { grams })} />
                  <button className="btn sm danger" style={{ padding: 0, width: 36 }} aria-label={`Retirer ${it.name}`} onClick={() => setItems(items.filter((_, k) => k !== i))}>
                    <Trash2 size={15} aria-hidden />
                  </button>
                </div>
              ))}
              <button className="btn sm secondary" style={{ marginTop: 10 }} onClick={() => setItems([...items, { name: '', emoji: '🍽️', grams: 100 }])}>
                <Plus size={16} aria-hidden /> Ajouter un aliment
              </button>
              {note && <p className="w-sub" style={{ margin: '10px 0 0' }}><Sparkles size={12} aria-hidden /> {note}</p>}
            </div>
            <button className="btn primary" disabled={!items.some((i) => i.name.trim())} onClick={confirm}>
              <Check size={18} aria-hidden /> Confirmer et calculer
            </button>
          </>
        )}

        {step === 'done' && result && totals && (
          <>
            <div className="card">
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <span className="ok-dot"><Check size={16} aria-hidden /></span>
                <strong>{dish} · ajouté à ton historique</strong>
              </div>
              <div className="macro-grid">
                <div className="macro"><strong>{Math.round(totals.p)} g</strong><small>Protéines</small></div>
                <div className="macro"><strong>{Math.round(totals.c)} g</strong><small>Glucides</small></div>
                <div className="macro"><strong>{Math.round(totals.f)} g</strong><small>Lipides</small></div>
                <div className="macro"><strong>{totals.k}</strong><small>kcal</small></div>
              </div>
              <ul className="audit">
                {result.items.map((i, k) => (
                  <li key={k}>
                    {i.emoji} {i.name} · {i.grams} g
                    <small>P {i.proteinG} g · G {i.carbsG} g · L {i.fatG} g · {i.kcal} kcal</small>
                  </li>
                ))}
              </ul>
              <p className="w-sub" style={{ margin: '8px 0 0' }}>
                {result.analyzer === 'internal_ai'
                  ? 'Calculé par l’IA interne.'
                  : result.analyzer === 'claude'
                    ? 'Calculé par l’IA.'
                    : result.note ?? 'Simulation locale.'}{' '}
                Tu peux tout corriger dans Nutrition → Historique.
              </p>
            </div>
            <button className="btn primary" onClick={onClose}>Terminer</button>
          </>
        )}

        {step === 'error' && (
          <div className="card">
            <strong>L'analyse n'a pas abouti</strong>
            <p className="muted" style={{ margin: '6px 0 12px' }}>{error}</p>
            <button className="btn primary" onClick={() => setStep(items.length ? 'review' : 'capture')}>Réessayer</button>
          </div>
        )}
      </div>
    </div>
  );
}
