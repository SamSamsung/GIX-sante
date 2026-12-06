/**
 * Premier lancement (≈ 2 min, une seule fois) : bienvenue → partage avec le staff (consentement
 * explicite, par catégorie) → montre → mon compte → mon objectif → modules.
 */
import { Check, ChevronLeft, Watch } from 'lucide-react';
import { useMemo, useState } from 'react';
import { computeTargets, DEFAULT_LAYOUT, DEFAULT_PERSONAL, toISODate, type Consent, type Goal, type PersonalInfo, type ProviderId, type WidgetPref } from '@gix/core';
import { Toggle } from '../components/Form';
import { GoalPicker, PersonalForm, TargetsCard } from '../components/ProfileForms';
import type { Api, DemoUser } from '../lib/api';
import { haptic } from '../lib/ui';
import { WIDGET_LABEL } from '../widgets/CustomizeSheet';

const SCOPES: Array<{ id: Consent['scope'][number]; label: string }> = [
  { id: 'sleep', label: 'Sommeil' },
  { id: 'activity', label: 'Activité et séances' },
  { id: 'heart', label: 'Fréquence cardiaque et VFC' },
  { id: 'nutrition', label: 'Repas et hydratation' },
  { id: 'pain', label: 'Douleurs et ressenti' },
  { id: 'injuries', label: 'Récupération (blessures)' },
];

const PROVIDERS: Array<{ id: ProviderId | 'none'; label: string; hint: string }> = [
  { id: 'garmin', label: 'Garmin', hint: 'Garmin Connect' },
  { id: 'polar', label: 'Polar', hint: 'Polar Flow' },
  { id: 'apple_health', label: 'Apple Watch', hint: 'Apple Santé (app compagnon iOS)' },
  { id: 'oura', label: 'Oura Ring', hint: 'Bague · sommeil et récupération' },
  { id: 'whoop', label: 'WHOOP', hint: 'Bracelet · récupération et effort' },
  { id: 'health_connect', label: 'Android', hint: 'Health Connect' },
  { id: 'none', label: 'Plus tard', hint: 'Je n’ai pas de montre pour l’instant' },
];

export function Onboarding({ api, user, onDone }: { api: Api; user: DemoUser; onDone: () => void }) {
  const [step, setStep] = useState(0);
  const [scope, setScope] = useState<Consent['scope']>(SCOPES.map((s) => s.id));
  const [provider, setProvider] = useState<ProviderId | 'none'>('garmin');
  const [personal, setPersonal] = useState<PersonalInfo>({ ...DEFAULT_PERSONAL });
  const [goal, setGoal] = useState<Pick<Goal, 'type' | 'pace' | 'targetWeightKg'>>({ type: 'maintien', pace: 'standard' });
  const [layout, setLayout] = useState<WidgetPref[]>(DEFAULT_LAYOUT.map((w) => ({ ...w })));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const preview = useMemo(() => computeTargets(personal, goal, [], toISODate(new Date())), [personal, goal]);
  const total = 6;
  const next = () => {
    haptic(8);
    setStep((s) => Math.min(total - 1, s + 1));
    window.scrollTo(0, 0);
  };

  const finish = async () => {
    setBusy(true);
    try {
      // Accès Garmin entreprise : inscription sans montre simulée, puis autorisation réelle chez Garmin
      const realGarmin = provider === 'garmin' && api.garminEnterprise;
      const timeZone = (() => {
        try {
          return Intl.DateTimeFormat().resolvedOptions().timeZone;
        } catch {
          return undefined;
        }
      })();
      await api.command(user.id, { type: 'onboarding.complete', personal, goal, provider: realGarmin ? 'none' : provider, layout, consent: scope, timeZone });
      haptic([10, 40, 20]);
      if (realGarmin) {
        location.href = await api.garminConnect(user.id);
        return;
      }
      onDone();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <div className="screen sub">
      <main className="page" style={{ paddingBottom: 40 }}>
        {step > 0 && (
          <button className="back" onClick={() => setStep(step - 1)}>
            <ChevronLeft size={20} aria-hidden /> Retour
          </button>
        )}
        <div className="steps-dots" aria-label={`Étape ${step + 1} sur ${total}`}>
          {Array.from({ length: total }, (_, i) => <i key={i} className={i <= step ? 'on' : ''} />)}
        </div>

        {step === 0 && (
          <div className="login" style={{ minHeight: 'auto', padding: '40px 0 20px' }}>
            <h1>Bienvenue,<br /><em>{user.firstName}.</em></h1>
            <p className="muted">Ton suivi santé au quotidien : sommeil, récupération, nutrition. La montre fait le gros du travail, tu complètes en quelques taps si tu veux.</p>
            <button className="btn primary" style={{ marginTop: 20 }} onClick={next}>C'est parti</button>
          </div>
        )}

        {step === 1 && (
          <>
            <h1 className="screen-title">Partage avec ton médecin</h1>
            <div className="card">
              <p className="muted" style={{ marginTop: 0, lineHeight: 1.5 }}>
                Tes données sont partagées avec <strong>ton médecin référent</strong> pour veiller sur ta santé. Il peut aussi ajouter des informations (blessure, consigne, rendez-vous). Tout est tracé : tu vois chaque consultation dans ton Profil. Tu peux retirer ton accord à tout moment.
              </p>
              {SCOPES.map((s) => (
                <div key={s.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '8px 0', borderBottom: '1px solid var(--line)' }}>
                  <span>{s.label}</span>
                  <Toggle on={scope.includes(s.id)} label={s.label} onChange={(on) => setScope(on ? [...scope, s.id] : scope.filter((x) => x !== s.id))} />
                </div>
              ))}
            </div>
            <button className="btn primary" onClick={next}>{scope.length ? 'J’accepte ce partage' : 'Continuer sans partage'}</button>
          </>
        )}

        {step === 2 && (
          <>
            <h1 className="screen-title">Ta montre</h1>
            <p className="muted">Sommeil, fréquence cardiaque, activité et hydratation estimée se rempliront tout seuls.</p>
            <div style={{ display: 'grid', gap: 6, marginBottom: 12 }}>
              {PROVIDERS.map((p) => (
                <button key={p.id} type="button" className={`hist-row ${provider === p.id ? 'sel' : ''}`} aria-pressed={provider === p.id} onClick={() => setProvider(p.id)}>
                  <span>
                    <span className="t"><Watch size={15} aria-hidden /> {p.label}</span>
                    <span className="s">{p.hint}</span>
                  </span>
                  {provider === p.id && <Check size={18} aria-hidden />}
                </button>
              ))}
            </div>
            {provider !== 'none' && (
              <p className="w-sub">
                Une période de calibration de 7 jours démarre : elle établit ta ligne de base, et tes scores sont marqués « provisoires » pendant ce temps. La connexion réelle passe par l'autorisation officielle de la marque.{api.garminEnterprise && provider === 'garmin' ? ' À la fin de l’inscription, tu te connectes sur le site de Garmin et tu choisis ce que tu partages.' : ' Dans ce prototype, elle est simulée en attendant la validation partenaire Garmin.'}
              </p>
            )}
            <button className="btn primary" onClick={next}>{provider === 'none' ? 'Plus tard' : 'Connecter'}</button>
          </>
        )}

        {step === 3 && (
          <>
            <h1 className="screen-title">Mon compte</h1>
            <p className="muted">Pour calculer tes besoins. Tout se modifie ensuite dans le Profil.</p>
            <div className="card">
              <PersonalForm value={personal} onChange={setPersonal} />
            </div>
            <button className="btn primary" onClick={next}>Continuer</button>
          </>
        )}

        {step === 4 && (
          <>
            <h1 className="screen-title">Mon objectif</h1>
            <div className="card">
              <GoalPicker value={goal} onChange={setGoal} weightKg={personal.weightKg} />
              <TargetsCard plan={preview} weightKg={personal.weightKg} goal={goal} />
            </div>
            <button className="btn primary" onClick={next}>Continuer</button>
          </>
        )}

        {step === 5 && (
          <>
            <h1 className="screen-title">Ton tableau de bord</h1>
            <p className="muted">Coche ce que tu veux voir. L'ordre se change ensuite par glisser-déposer.</p>
            <div className="card">
              {layout.map((w) => (
                <div key={w.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '8px 0', borderBottom: '1px solid var(--line)', gap: 10 }}>
                  <span>
                    <strong style={{ fontSize: 14 }}>{WIDGET_LABEL[w.id].name}</strong>
                    <small className="w-sub" style={{ display: 'block' }}>{WIDGET_LABEL[w.id].hint}</small>
                  </span>
                  <Toggle on={w.visible} label={WIDGET_LABEL[w.id].name} onChange={(visible) => setLayout(layout.map((x) => (x.id === w.id ? { ...x, visible } : x)))} />
                </div>
              ))}
            </div>
            <button className="btn primary" disabled={busy} onClick={finish}>Terminer</button>
            {error && <p className="w-sub" role="alert">{error}</p>}
          </>
        )}
      </main>
    </div>
  );
}
