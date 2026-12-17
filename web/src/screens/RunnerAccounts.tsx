import { useRef, useState, type FormEvent, type ReactNode } from 'react';
import { action, safeHttpUrl, type RunnerStatus } from '../api';
import { Card } from '../motion-kit';
import { Confirm, Dot, claudeTone, when } from '../runner-kit';

const BASE = '/ui/runner/auth';
const input = 'w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm';
const btn = 'rounded-full bg-accent px-4 py-1.5 text-sm text-accent-fg disabled:opacity-50';
const ghost = 'rounded-full border border-border px-4 py-1.5 text-sm hover:text-accent disabled:opacity-50';

/** The runner refuses credentials over plain HTTP: say so clearly, never work around it. */
function ErrorLine({ message }: { message: string | null }) {
  if (!message) return null;
  if (/plain http/i.test(message)) {
    return (
      <div role="alert" className="rounded-lg border border-warn bg-surface-2 p-3 text-sm">
        <p className="font-medium">Connexion non chiffrée : le runner refuse de recevoir des identifiants en HTTP.</p>
        <p className="mt-1 text-muted">Ouvrez cette interface en HTTPS (via le proxy) pour vous connecter. {message}</p>
      </div>
    );
  }
  return <p role="alert" className="text-sm text-danger">{message}</p>;
}

function Fallback({ label, children }: { label: string; children: ReactNode }) {
  return (
    <details className="text-sm">
      <summary className="cursor-pointer text-muted hover:text-fg">{label}</summary>
      <div className="mt-3 space-y-2">{children}</div>
    </details>
  );
}

type Step = 'idle' | 'link' | 'code';

export function ClaudeAccount({ claude, onChange }: { claude: RunnerStatus['claude']; onChange: () => void }) {
  const [step, setStep] = useState<Step>('idle');
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmOut, setConfirmOut] = useState(false);
  const codeRef = useRef<HTMLInputElement>(null);
  const tokenRef = useRef<HTMLInputElement>(null);
  const tone = claudeTone(claude);

  const run = async (fn: () => Promise<unknown>, then?: () => void) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      then?.();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const start = () =>
    run(async () => {
      const r = await action<{ url?: string }>(`${BASE}/claude/start`);
      if (!r.url) throw new Error('Pas d’adresse de connexion reçue.');
      setUrl(r.url);
      setStep('link');
    });
  const submit = (field: 'code' | 'token') => (e: FormEvent) => {
    e.preventDefault();
    const ref = field === 'code' ? codeRef : tokenRef;
    const value = ref.current?.value ?? '';
    if (ref.current) ref.current.value = ''; // gone from the DOM before the request leaves
    if (!value.trim()) return;
    void run(
      () => action(`${BASE}/claude/${field}`, { [field]: value }),
      () => {
        setStep('idle');
        setUrl(null);
        onChange();
      },
    );
  };
  const safe = url ? safeHttpUrl(url) : null;

  return (
    <Card className="space-y-4 p-6">
      <div id="claude-account" className="scroll-mt-8 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-lg">Compte Claude</h2>
          <Dot tone={tone.tone} label={tone.text} />
        </div>
        {step === 'idle' && (
          <div className="flex flex-wrap gap-2">
            <button type="button" className={btn} disabled={busy} onClick={start}>{claude.signedIn ? 'Se reconnecter' : 'Se connecter'}</button>
            {claude.signedIn && <button type="button" className={ghost} disabled={busy} onClick={() => setConfirmOut(true)}>Se déconnecter</button>}
          </div>
        )}
        {step === 'link' && (
          <div className="space-y-2 text-sm">
            <p>1. Ouvrez la page de connexion Claude, autorisez l’accès, puis copiez le code affiché.</p>
            {safe ? (
              <a href={safe} target="_blank" rel="noopener noreferrer" className="break-all text-accent hover:underline">{safe}</a>
            ) : (
              <p className="text-danger">L’adresse reçue n’est pas une adresse web valide.</p>
            )}
            <div className="flex gap-2">
              <button type="button" className={btn} onClick={() => setStep('code')}>J’ai le code</button>
              <button type="button" className={ghost} onClick={() => setStep('idle')}>Annuler</button>
            </div>
          </div>
        )}
        {step === 'code' && (
          <form onSubmit={submit('code')} className="space-y-2 text-sm">
            <label htmlFor="claude-code" className="block">2. Collez le code de connexion</label>
            <input id="claude-code" ref={codeRef} type="password" autoComplete="off" spellCheck={false} className={input} />
            <div className="flex gap-2">
              <button type="submit" className={btn} disabled={busy}>Valider</button>
              <button type="button" className={ghost} onClick={() => setStep('idle')}>Annuler</button>
            </div>
          </form>
        )}
        <ErrorLine message={error} />
        <Fallback label="Jeton manuel (claude setup-token)">
          <p className="text-muted">Lancez <code>claude setup-token</code> sur n’importe quelle machine et collez le jeton ici.</p>
          <form onSubmit={submit('token')} className="flex gap-2">
            <input aria-label="Jeton setup-token" ref={tokenRef} type="password" autoComplete="off" spellCheck={false} placeholder="sk-ant-oat01-…" className={input} />
            <button type="submit" className={btn} disabled={busy}>Enregistrer</button>
          </form>
        </Fallback>
      </div>
      {confirmOut && (
        <Confirm
          title="Se déconnecter de Claude ?"
          confirmLabel="Se déconnecter"
          onCancel={() => setConfirmOut(false)}
          onConfirm={() => {
            setConfirmOut(false);
            void run(() => action(`${BASE}/claude/signout`), onChange);
          }}
        >
          Les jobs qui appellent Claude échoueront tant que vous ne vous reconnectez pas.
        </Confirm>
      )}
    </Card>
  );
}

interface IgLine {
  status?: string;
  kind?: string;
  message?: string;
}

export function InstagramAccount({ ig, onChange }: { ig: RunnerStatus['instagram']; onChange: () => void }) {
  const [codeKind, setCodeKind] = useState<'2fa' | 'challenge' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmForget, setConfirmForget] = useState(false);
  const userRef = useRef<HTMLInputElement>(null);
  const passRef = useRef<HTMLInputElement>(null);
  const cookieRef = useRef<HTMLInputElement>(null);
  const codeRef = useRef<HTMLInputElement>(null);

  const handle = (r: IgLine) => {
    if (r.status === 'ok') {
      setCodeKind(null);
      onChange();
    } else if (r.status === 'code_required') {
      setCodeKind(r.kind === '2fa' ? '2fa' : 'challenge');
    } else {
      setError(r.message || 'Connexion impossible.');
    }
  };
  const run = async (fn: () => Promise<IgLine | unknown>, then?: (r: IgLine) => void) => {
    setBusy(true);
    setError(null);
    try {
      (then ?? handle)((await fn()) as IgLine);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const take = (ref: { current: HTMLInputElement | null }) => {
    const v = ref.current?.value ?? '';
    if (ref.current) ref.current.value = '';
    return v;
  };
  const login = (e: FormEvent) => {
    e.preventDefault();
    const username = userRef.current?.value ?? '';
    const password = take(passRef);
    if (!username.trim() || !password) return;
    void run(() => action(`${BASE}/ig/login`, { username, password }));
  };
  const cookie = (e: FormEvent) => {
    e.preventDefault();
    const sessionid = take(cookieRef);
    if (sessionid.trim()) void run(() => action(`${BASE}/ig/login`, { sessionid }));
  };
  const code = (e: FormEvent) => {
    e.preventDefault();
    const c = take(codeRef);
    if (c.trim()) void run(() => action(`${BASE}/ig/code`, { code: c }));
  };

  return (
    <Card className="space-y-4 p-6">
      <div id="instagram-account" className="scroll-mt-8 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-lg">Compte Instagram</h2>
          {ig.ok ? (
            <Dot tone="ok" label={`Session valide${ig.username ? ` (@${ig.username})` : ''}`} />
          ) : ig.checkedAt ? (
            <Dot tone="danger" label={`Déconnecté (vérifié ${when(ig.checkedAt)})`} />
          ) : (
            <Dot tone="idle" label="Non vérifié" />
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={ghost} disabled={busy} onClick={() => void run(() => action(`${BASE}/ig/check`), onChange)}>Vérifier maintenant</button>
          {ig.ok && <button type="button" className={ghost} disabled={busy} onClick={() => setConfirmForget(true)}>Oublier la session</button>}
        </div>
        {codeKind ? (
          <form onSubmit={code} className="space-y-2 text-sm">
            <label htmlFor="ig-code" className="block">
              {codeKind === '2fa' ? 'Double authentification activée : saisissez le code de votre application.' : 'Instagram vous a envoyé un code de sécurité par e-mail ou SMS : saisissez-le.'}
            </label>
            <input id="ig-code" ref={codeRef} type="password" autoComplete="off" inputMode="numeric" className={input} />
            <div className="flex gap-2">
              <button type="submit" className={btn} disabled={busy}>Valider</button>
              <button type="button" className={ghost} onClick={() => setCodeKind(null)}>Recommencer</button>
            </div>
          </form>
        ) : (
          <form onSubmit={login} className="grid gap-2 text-sm sm:grid-cols-2">
            <label className="space-y-1">
              <span className="text-muted">Nom d’utilisateur</span>
              <input ref={userRef} type="text" autoComplete="off" autoCapitalize="none" spellCheck={false} className={input} />
            </label>
            <label className="space-y-1">
              <span className="text-muted">Mot de passe</span>
              <input ref={passRef} type="password" autoComplete="off" className={input} />
            </label>
            <div className="sm:col-span-2">
              <button type="submit" className={btn} disabled={busy}>Se connecter</button>
            </div>
          </form>
        )}
        <ErrorLine message={error} />
        <Fallback label="Coller le cookie sessionid">
          <p className="text-muted">Copiez le cookie <code>sessionid</code> d’un navigateur connecté à Instagram.</p>
          <form onSubmit={cookie} className="flex gap-2">
            <input aria-label="Cookie sessionid" ref={cookieRef} type="password" autoComplete="off" spellCheck={false} className={input} />
            <button type="submit" className={btn} disabled={busy}>Enregistrer</button>
          </form>
        </Fallback>
      </div>
      {confirmForget && (
        <Confirm
          title="Oublier la session Instagram ?"
          confirmLabel="Oublier"
          onCancel={() => setConfirmForget(false)}
          onConfirm={() => {
            setConfirmForget(false);
            void run(() => action(`${BASE}/ig/forget`), onChange);
          }}
        >
          La session enregistrée est supprimée ; il faudra se reconnecter pour relire les reels.
        </Confirm>
      )}
    </Card>
  );
}
