import { useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react';
import { action, safeHttpUrl, type RunnerStatus } from '../api';
import { Icon, type IconName } from '../icons';
import { t } from '../i18n';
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
        <p className="font-medium">{t('Connexion non chiffrée : le runner refuse de recevoir des identifiants en HTTP.', 'Unencrypted connection: the runner refuses to receive credentials over HTTP.')}</p>
        <p className="mt-1 text-muted">{t('Ouvrez cette interface en HTTPS (via le proxy) pour vous connecter.', 'Open this interface over HTTPS (through the proxy) to sign in.')} {message}</p>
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

export const ClaudeTile = ({ claude, onOpen }: { claude: RunnerStatus['claude']; onOpen: () => void }) => <Tile id="claude-account" glyph="claude" name={t('Compte Claude', 'Claude account')} state={claudeState(claude)} onOpen={onOpen} />;
export const InstagramTile = ({ ig, onOpen }: { ig: RunnerStatus['instagram']; onOpen: () => void }) => <Tile id="instagram-account" glyph="instagram" name={t('Compte Instagram', 'Instagram account')} state={igState(ig)} onOpen={onOpen} />;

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
          <button type="button" aria-label={t('Fermer', 'Close')} onClick={onClose} className="btn rounded-full p-1 text-muted hover:text-fg"><Icon name="x" /></button>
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
      if (!r.url) throw new Error(t('Pas d’adresse de connexion reçue.', 'No sign-in address received.'));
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
      <AccountDialog name={t('Compte Claude', 'Claude account')} glyph="claude" state={claudeState(claude)} onClose={onClose} initialFocus={firstRef}>
        {step === 'idle' && (
          <div className="flex flex-wrap gap-2">
            <button type="button" ref={firstRef} autoFocus className={btn} disabled={!!busy} onClick={start}><Spin on={busy === 'start'} icon="refresh" />{claude.signedIn ? t('Se reconnecter', 'Reconnect') : t('Se connecter', 'Sign in')}</button>
            {claude.signedIn && <button type="button" className={ghost} disabled={!!busy} onClick={() => setConfirmOut(true)}><Spin on={busy === 'signout'} icon="logOut" />{t('Se déconnecter', 'Sign out')}</button>}
          </div>
        )}
        {step === 'link' && (
          <div className="space-y-2 text-sm">
            <p>{t('1. Ouvrez la page de connexion Claude, autorisez l’accès, puis copiez le code affiché.', '1. Open the Claude sign-in page, authorise access, then copy the code shown.')}</p>
            {safe ? (
              <a href={safe} target="_blank" rel="noopener noreferrer" className="break-all text-accent hover:underline">{safe}</a>
            ) : (
              <p className="text-danger">{t('L’adresse reçue n’est pas une adresse web valide.', 'The address received is not a valid web address.')}</p>
            )}
            <div className="flex gap-2">
              <button type="button" autoFocus className={btn} onClick={() => setStep('code')}>{t('J’ai le code', 'I have the code')}</button>
              <button type="button" className={ghost} onClick={() => setStep('idle')}>{t('Annuler', 'Cancel')}</button>
            </div>
          </div>
        )}
        {step === 'code' && (
          <form onSubmit={submit('code')} className="space-y-2 text-sm">
            <label htmlFor="claude-code" className="block">{t('2. Collez le code de connexion', '2. Paste the sign-in code')}</label>
            <input id="claude-code" ref={codeRef} autoFocus type="password" autoComplete="off" spellCheck={false} className={input} />
            <div className="flex gap-2">
              <button type="submit" className={btn} disabled={!!busy}><Spin on={busy === 'code'} />{t('Valider', 'Confirm')}</button>
              <button type="button" className={ghost} onClick={() => setStep('idle')}>{t('Annuler', 'Cancel')}</button>
            </div>
          </form>
        )}
        <ErrorLine message={error} />
        <Fallback label={t('Jeton manuel (claude setup-token)', 'Manual token (claude setup-token)')}>
          <p className="text-muted">{t('Lancez ', 'Run ')}<code>claude setup-token</code>{t(' sur n’importe quelle machine et collez le jeton ici.', ' on any machine and paste the token here.')}</p>
          <form onSubmit={submit('token')} className="flex gap-2">
            <input aria-label={t('Jeton setup-token', 'setup-token token')} ref={tokenRef} type="password" autoComplete="off" spellCheck={false} placeholder="sk-ant-oat01-…" className={input} />
            <button type="submit" className={btn} disabled={!!busy}><Spin on={busy === 'token'} />{t('Enregistrer', 'Save')}</button>
          </form>
        </Fallback>
      </AccountDialog>
      {confirmOut && (
        <Confirm
          title={t('Se déconnecter de Claude ?', 'Sign out of Claude?')}
          confirmLabel={t('Se déconnecter', 'Sign out')}
          onCancel={() => setConfirmOut(false)}
          onConfirm={() => {
            setConfirmOut(false);
            void run('signout', () => action(`${BASE}/claude/signout`), () => { onChange(); onClose(); });
          }}
        >
          {t('Les jobs qui appellent Claude échoueront tant que vous ne vous reconnectez pas.', 'Jobs that call Claude will fail until you sign in again.')}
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
      setError(r.message || t('Connexion impossible.', 'Cannot sign in.'));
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
      <AccountDialog name={t('Compte Instagram', 'Instagram account')} glyph="instagram" state={igState(ig)} onClose={onClose} initialFocus={ig.ok && !reconnect ? checkRef : userRef}>
        <div className="flex flex-wrap gap-2">
          <button type="button" ref={checkRef} className={ghost} disabled={!!busy} onClick={() => void run('check', () => action(`${BASE}/ig/check`), onChange)}><Spin on={busy === 'check'} />{t('Vérifier maintenant', 'Check now')}</button>
          {ig.ok && !reconnect && <button type="button" className={ghost} disabled={!!busy} onClick={() => setReconnect(true)}><Icon name="refresh" size={14} />{t('Se reconnecter', 'Reconnect')}</button>}
          {ig.ok && <button type="button" className={ghost} disabled={!!busy} onClick={() => setConfirmForget(true)}><Spin on={busy === 'forget'} icon="logOut" />{t('Oublier la session', 'Forget the session')}</button>}
        </div>
        {codeKind ? (
          <form onSubmit={code} className="space-y-2 text-sm">
            <label htmlFor="ig-code" className="block">
              {codeKind === '2fa' ? t('Double authentification activée : saisissez le code de votre application.', 'Two-factor authentication is on: enter the code from your app.') : t('Instagram vous a envoyé un code de sécurité par e-mail ou SMS : saisissez-le.', 'Instagram sent you a security code by email or SMS: enter it.')}
            </label>
            <input id="ig-code" ref={codeRef} autoFocus type="password" autoComplete="off" inputMode="numeric" className={input} />
            <div className="flex gap-2">
              <button type="submit" className={btn} disabled={!!busy}><Spin on={busy === 'code'} />{t('Valider', 'Confirm')}</button>
              <button type="button" className={ghost} onClick={() => setCodeKind(null)}>{t('Recommencer', 'Start over')}</button>
            </div>
          </form>
        ) : (!ig.ok || reconnect) && (
          <form onSubmit={login} className="grid gap-2 text-sm sm:grid-cols-2">
            <label className="space-y-1">
              <span className="text-muted">{t('Nom d’utilisateur', 'Username')}</span>
              <input ref={userRef} autoFocus type="text" autoComplete="off" autoCapitalize="none" spellCheck={false} className={input} />
            </label>
            <label className="space-y-1">
              <span className="text-muted">{t('Mot de passe', 'Password')}</span>
              <input ref={passRef} type="password" autoComplete="off" className={input} />
            </label>
            <div className="sm:col-span-2">
              <button type="submit" className={btn} disabled={!!busy}><Spin on={busy === 'login'} icon="refresh" />{t('Se connecter', 'Sign in')}</button>
            </div>
          </form>
        )}
        <ErrorLine message={error} />
        <Fallback label={t('Coller le cookie sessionid', 'Paste the sessionid cookie')}>
          <p className="text-muted">{t('Copiez le cookie ', 'Copy the ')}<code>sessionid</code>{t(' d’un navigateur connecté à Instagram.', ' cookie from a browser signed in to Instagram.')}</p>
          <form onSubmit={cookie} className="flex gap-2">
            <input aria-label={t('Cookie sessionid', 'sessionid cookie')} ref={cookieRef} type="password" autoComplete="off" spellCheck={false} className={input} />
            <button type="submit" className={btn} disabled={!!busy}><Spin on={busy === 'cookie'} />{t('Enregistrer', 'Save')}</button>
          </form>
        </Fallback>
      </AccountDialog>
      {confirmForget && (
        <Confirm
          title={t('Oublier la session Instagram ?', 'Forget the Instagram session?')}
          confirmLabel={t('Oublier', 'Forget')}
          onCancel={() => setConfirmForget(false)}
          onConfirm={() => {
            setConfirmForget(false);
            void run('forget', () => action(`${BASE}/ig/forget`), () => { onChange(); onClose(); });
          }}
        >
          {t('La session enregistrée est supprimée ; il faudra se reconnecter pour relire les reels.', 'The saved session is deleted; you will need to sign in again to read reels.')}
        </Confirm>
      )}
    </>
  );
}
