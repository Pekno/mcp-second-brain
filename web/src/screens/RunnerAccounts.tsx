import { useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react';
import { action, safeHttpUrl, type RunnerStatus } from '../api';
import { Icon, type IconName } from '../icons';
import { Confirm, Dialog, ToneBadge as Badge, claudeTone, igState, type Tone } from '../runner-kit';

const BASE = '/ui/runner/auth';
const input = 'w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm';
const btn = 'btn inline-flex items-center gap-1.5 rounded-full bg-accent px-4 py-1.5 text-sm text-accent-fg';
const ghost = 'btn inline-flex items-center gap-1.5 rounded-full border border-border px-4 py-1.5 text-sm hover:text-accent';

/** The runner refuses credentials over plain HTTP: say so clearly, never work around it. */
function ErrorLine({ message }: { message: string | null }) {
  if (!message) return null;
  if (/plain http/i.test(message)) {
    return (
      <div role="alert" className="pop-in rounded-lg border border-warn bg-surface-2 p-3 text-sm">
        <p className="font-medium">Connexion non chiffrée : le runner refuse de recevoir des identifiants en HTTP.</p>
        <p className="mt-1 text-muted">Ouvrez cette interface en HTTPS (via le proxy) pour vous connecter. {message}</p>
      </div>
    );
  }
  return <p role="alert" className="pop-in text-sm text-danger">{message}</p>;
}

function Fallback({ label, children }: { label: string; children: ReactNode }) {
  return (
    <details className="group disclosure text-sm">
      <summary className="flex list-none items-center gap-1.5 text-muted transition-colors hover:text-fg [&::-webkit-details-marker]:hidden">
        <Icon name="chevronRight" size={14} className="transition-transform duration-200 ease-out group-open:rotate-90 motion-reduce:transition-none" />
        {label}
      </summary>
      <div className="mt-3 space-y-2">{children}</div>
    </details>
  );
}

type State = { tone: Tone; text: string };

/** The clicked button's icon becomes a spinner while its request runs. */
const Spin = ({ on, icon }: { on: boolean; icon?: IconName }) =>
  on ? <Icon name="loader" size={14} className="animate-spin motion-reduce:animate-none" /> : icon ? <Icon name={icon} size={14} /> : null;
export const claudeState = (c: RunnerStatus['claude']): State => claudeTone(c);

function Tile({ id, glyph, name, state, onOpen }: { id: string; glyph: IconName; name: string; state: State; onOpen: () => void }) {
  return (
    <button type="button" id={id} aria-haspopup="dialog" data-tone={state.tone} onClick={onOpen} className="btn group glass-card flex w-full items-center gap-3 p-4 text-left hover:border-accent/50 sm:w-auto sm:min-w-72 scroll-mt-8">
      <Badge glyph={glyph} tone={state.tone} lift />
      <span className="min-w-0">
        <span className="block font-medium">{name}</span>
        <span className="block text-sm text-muted">{state.text}</span>
      </span>
      <Icon name="chevronRight" size={16} className="ml-auto text-muted" />
    </button>
  );
}

export const ClaudeTile = ({ claude, onOpen }: { claude: RunnerStatus['claude']; onOpen: () => void }) => <Tile id="claude-account" glyph="claude" name="Compte Claude" state={claudeState(claude)} onOpen={onOpen} />;
export const InstagramTile = ({ ig, onOpen }: { ig: RunnerStatus['instagram']; onOpen: () => void }) => <Tile id="instagram-account" glyph="instagram" name="Compte Instagram" state={igState(ig)} onOpen={onOpen} />;

/** Modal shell + header. Mounted only while open, so the step, typed values and error are gone on close. */
function AccountDialog({ name, glyph, state, onClose, initialFocus, children }: { name: string; glyph: IconName; state: State; onClose: () => void; initialFocus: RefObject<HTMLElement | null>; children: ReactNode }) {
  return (
    <Dialog title={name} onClose={onClose} className="max-w-md" initialFocus={initialFocus}>
      <div className="space-y-4">
        <div className="flex items-start gap-3">
          <Badge glyph={glyph} tone={state.tone} small />
          <div className="min-w-0 flex-1">
            <h2 className="text-lg">{name}</h2>
            <p aria-live="polite" className="text-sm text-muted">{state.text}</p>
          </div>
          <button type="button" aria-label="Fermer" onClick={onClose} className="btn rounded-full p-1 text-muted hover:text-fg"><Icon name="x" /></button>
        </div>
        {children}
      </div>
    </Dialog>
  );
}

type Step = 'idle' | 'link' | 'code';
// `autoFocus` on each step's first control: a step change unmounts the focused one, and focus must stay inside the modal.

export function ClaudeDialog({ claude, onChange, onClose }: { claude: RunnerStatus['claude']; onChange: () => void; onClose: () => void }) {
  const [step, setStep] = useState<Step>('idle');
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null); // the action in flight: its button spins, all are disabled
  const [confirmOut, setConfirmOut] = useState(false);
  const codeRef = useRef<HTMLInputElement>(null);
  const tokenRef = useRef<HTMLInputElement>(null);
  const firstRef = useRef<HTMLButtonElement>(null);

  const run = async (key: string, fn: () => Promise<unknown>, then?: () => void) => {
    setBusy(key);
    setError(null);
    try {
      await fn();
      then?.();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const start = () =>
    run('start', async () => {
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
      field,
      () => action(`${BASE}/claude/${field}`, { [field]: value }),
      () => {
        setStep('idle');
        setUrl(null);
        onChange();
        onClose();
      },
    );
  };
  const safe = url ? safeHttpUrl(url) : null;

  return (
    <>
      <AccountDialog name="Compte Claude" glyph="claude" state={claudeState(claude)} onClose={onClose} initialFocus={firstRef}>
        {step === 'idle' && (
          <div className="flex flex-wrap gap-2">
            <button type="button" ref={firstRef} autoFocus className={btn} disabled={!!busy} onClick={start}><Spin on={busy === 'start'} icon="refresh" />{claude.signedIn ? 'Se reconnecter' : 'Se connecter'}</button>
            {claude.signedIn && <button type="button" className={ghost} disabled={!!busy} onClick={() => setConfirmOut(true)}><Spin on={busy === 'signout'} icon="logOut" />Se déconnecter</button>}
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
              <button type="button" autoFocus className={btn} onClick={() => setStep('code')}>J’ai le code</button>
              <button type="button" className={ghost} onClick={() => setStep('idle')}>Annuler</button>
            </div>
          </div>
        )}
        {step === 'code' && (
          <form onSubmit={submit('code')} className="space-y-2 text-sm">
            <label htmlFor="claude-code" className="block">2. Collez le code de connexion</label>
            <input id="claude-code" ref={codeRef} autoFocus type="password" autoComplete="off" spellCheck={false} className={input} />
            <div className="flex gap-2">
              <button type="submit" className={btn} disabled={!!busy}><Spin on={busy === 'code'} />Valider</button>
              <button type="button" className={ghost} onClick={() => setStep('idle')}>Annuler</button>
            </div>
          </form>
        )}
        <ErrorLine message={error} />
        <Fallback label="Jeton manuel (claude setup-token)">
          <p className="text-muted">Lancez <code>claude setup-token</code> sur n’importe quelle machine et collez le jeton ici.</p>
          <form onSubmit={submit('token')} className="flex gap-2">
            <input aria-label="Jeton setup-token" ref={tokenRef} type="password" autoComplete="off" spellCheck={false} placeholder="sk-ant-oat01-…" className={input} />
            <button type="submit" className={btn} disabled={!!busy}><Spin on={busy === 'token'} />Enregistrer</button>
          </form>
        </Fallback>
      </AccountDialog>
      {confirmOut && (
        <Confirm
          title="Se déconnecter de Claude ?"
          confirmLabel="Se déconnecter"
          onCancel={() => setConfirmOut(false)}
          onConfirm={() => {
            setConfirmOut(false);
            void run('signout', () => action(`${BASE}/claude/signout`), () => { onChange(); onClose(); });
          }}
        >
          Les jobs qui appellent Claude échoueront tant que vous ne vous reconnectez pas.
        </Confirm>
      )}
    </>
  );
}

interface IgLine {
  status?: string;
  kind?: string;
  message?: string;
}

export function InstagramDialog({ ig, onChange, onClose }: { ig: RunnerStatus['instagram']; onChange: () => void; onClose: () => void }) {
  const [reconnect, setReconnect] = useState(false); // a valid session hides the credential fields until asked
  const [codeKind, setCodeKind] = useState<'2fa' | 'challenge' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null); // the action in flight: its button spins, all are disabled
  const [confirmForget, setConfirmForget] = useState(false);
  const userRef = useRef<HTMLInputElement>(null);
  const passRef = useRef<HTMLInputElement>(null);
  const cookieRef = useRef<HTMLInputElement>(null);
  const codeRef = useRef<HTMLInputElement>(null);
  const checkRef = useRef<HTMLButtonElement>(null);

  const handle = (r: IgLine) => {
    if (r.status === 'ok') {
      setCodeKind(null);
      setReconnect(false);
      onChange();
      onClose();
    } else if (r.status === 'code_required') {
      setCodeKind(r.kind === '2fa' ? '2fa' : 'challenge');
    } else {
      setError(r.message || 'Connexion impossible.');
    }
  };
  const run = async (key: string, fn: () => Promise<IgLine | unknown>, then?: (r: IgLine) => void) => {
    setBusy(key);
    setError(null);
    try {
      (then ?? handle)((await fn()) as IgLine);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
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
    void run('login', () => action(`${BASE}/ig/login`, { username, password }));
  };
  const cookie = (e: FormEvent) => {
    e.preventDefault();
    const sessionid = take(cookieRef);
    if (sessionid.trim()) void run('cookie', () => action(`${BASE}/ig/login`, { sessionid }));
  };
  const code = (e: FormEvent) => {
    e.preventDefault();
    const c = take(codeRef);
    if (c.trim()) void run('code', () => action(`${BASE}/ig/code`, { code: c }));
  };

  return (
    <>
      <AccountDialog name="Compte Instagram" glyph="instagram" state={igState(ig)} onClose={onClose} initialFocus={ig.ok && !reconnect ? checkRef : userRef}>
        <div className="flex flex-wrap gap-2">
          <button type="button" ref={checkRef} className={ghost} disabled={!!busy} onClick={() => void run('check', () => action(`${BASE}/ig/check`), onChange)}><Spin on={busy === 'check'} />Vérifier maintenant</button>
          {ig.ok && !reconnect && <button type="button" className={ghost} disabled={!!busy} onClick={() => setReconnect(true)}><Icon name="refresh" size={14} />Se reconnecter</button>}
          {ig.ok && <button type="button" className={ghost} disabled={!!busy} onClick={() => setConfirmForget(true)}><Spin on={busy === 'forget'} icon="logOut" />Oublier la session</button>}
        </div>
        {codeKind ? (
          <form onSubmit={code} className="space-y-2 text-sm">
            <label htmlFor="ig-code" className="block">
              {codeKind === '2fa' ? 'Double authentification activée : saisissez le code de votre application.' : 'Instagram vous a envoyé un code de sécurité par e-mail ou SMS : saisissez-le.'}
            </label>
            <input id="ig-code" ref={codeRef} autoFocus type="password" autoComplete="off" inputMode="numeric" className={input} />
            <div className="flex gap-2">
              <button type="submit" className={btn} disabled={!!busy}><Spin on={busy === 'code'} />Valider</button>
              <button type="button" className={ghost} onClick={() => setCodeKind(null)}>Recommencer</button>
            </div>
          </form>
        ) : (!ig.ok || reconnect) && (
          <form onSubmit={login} className="grid gap-2 text-sm sm:grid-cols-2">
            <label className="space-y-1">
              <span className="text-muted">Nom d’utilisateur</span>
              <input ref={userRef} autoFocus type="text" autoComplete="off" autoCapitalize="none" spellCheck={false} className={input} />
            </label>
            <label className="space-y-1">
              <span className="text-muted">Mot de passe</span>
              <input ref={passRef} type="password" autoComplete="off" className={input} />
            </label>
            <div className="sm:col-span-2">
              <button type="submit" className={btn} disabled={!!busy}><Spin on={busy === 'login'} icon="refresh" />Se connecter</button>
            </div>
          </form>
        )}
        <ErrorLine message={error} />
        <Fallback label="Coller le cookie sessionid">
          <p className="text-muted">Copiez le cookie <code>sessionid</code> d’un navigateur connecté à Instagram.</p>
          <form onSubmit={cookie} className="flex gap-2">
            <input aria-label="Cookie sessionid" ref={cookieRef} type="password" autoComplete="off" spellCheck={false} className={input} />
            <button type="submit" className={btn} disabled={!!busy}><Spin on={busy === 'cookie'} />Enregistrer</button>
          </form>
        </Fallback>
      </AccountDialog>
      {confirmForget && (
        <Confirm
          title="Oublier la session Instagram ?"
          confirmLabel="Oublier"
          onCancel={() => setConfirmForget(false)}
          onConfirm={() => {
            setConfirmForget(false);
            void run('forget', () => action(`${BASE}/ig/forget`), () => { onChange(); onClose(); });
          }}
        >
          La session enregistrée est supprimée ; il faudra se reconnecter pour relire les reels.
        </Confirm>
      )}
    </>
  );
}
