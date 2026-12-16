import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Button } from "../../components/ui/Button";
import { TextField } from "../../components/ui/TextField";
import { useI18n } from "../../lib/i18n";
import { errorText } from "../../lib/load";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import {
  DEFAULT_SERVER, isOfflineMode, login, onOfflineModeChange, onSessionExpired, register,
  sessionStatus, setOfflineMode, type Session,
} from "../../lib/remote";

// Server mode only: shows the sign-in form until the Rust side holds a session, unless the user enters offline mode.
// The password goes straight to Rust (remote_login) and is never stored; Rust keeps the refresh token.

type Gate =
  | { state: "checking" }
  | { state: "signedOut"; session: Session | null }
  | { state: "signedIn" }
  | { state: "offline" };

export function ServerGate({ children }: { children: ReactNode }) {
  const [gate, setGate] = useState<Gate>(() => (isOfflineMode() ? { state: "offline" } : { state: "checking" }));

  useEffect(() => {
    let alive = true;
    const checkSession = () => {
      sessionStatus()
        .then((session) => alive && setGate(session.logged_in ? { state: "signedIn" } : { state: "signedOut", session }))
        .catch(() => alive && setGate({ state: "signedOut", session: null }));
    };
    if (!isOfflineMode()) checkSession();
    const stopExpired = onSessionExpired(() => {
      if (!isOfflineMode()) setGate({ state: "signedOut", session: null });
    });
    const stopOffline = onOfflineModeChange((offline) => {
      if (!alive) return;
      if (offline) {
        setGate({ state: "offline" });
      } else {
        checkSession();
      }
    });
    return () => {
      alive = false;
      stopExpired();
      stopOffline();
    };
  }, []);

  if (gate.state === "signedIn" || gate.state === "offline") return <>{children}</>;
  if (gate.state === "checking") return <CheckingView />;
  return (
    <LoginView
      lastSession={gate.session}
      onSignedIn={() => setGate({ state: "signedIn" })}
      onOffline={() => {
        setOfflineMode(true);
        setGate({ state: "offline" });
      }}
    />
  );
}

function CheckingView() {
  const { t } = useI18n();
  return <main className="login"><p className="muted" role="status">{t("login.checking")}</p></main>;
}

type Mode = "signIn" | "signUp";

function LoginView({ lastSession, onSignedIn, onOffline }: {
  lastSession: Session | null;
  onSignedIn: () => void;
  onOffline: () => void;
}) {
  const { t, engine } = useI18n();
  const [mode, setMode] = useState<Mode>("signIn");
  const [server, setServer] = useState(lastSession?.server ?? DEFAULT_SERVER);
  const [email, setEmail] = useState(lastSession?.email ?? "");
  const [password, setPassword] = useState("");
  const [invite, setInvite] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const signUp = mode === "signUp";

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (signUp) await register(server, email, password, invite);
      else await login(server, email, password);
      setPassword("");
      setInvite("");
      onSignedIn();
    } catch (err) {
      setError(engine(errorText(err)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="login">
      <form className="login__form" onSubmit={(e) => void submit(e)} aria-labelledby="login-title">
        <p className="eyebrow login__brand">Mu(syr)ic</p>
        <h1 id="login-title">{signUp ? t("login.signUpTitle") : t("login.title")}</h1>
        <p className="muted">{t("login.intro")}</p>
        <SegmentedControl label={t("login.mode")} hideLabel value={mode} disabled={busy}
          options={[{ value: "signIn", label: t("login.title") }, { value: "signUp", label: t("login.signUpTitle") }]}
          onChange={(next) => { setMode(next); setError(null); }} />
        {!DEFAULT_SERVER && (
          <TextField label={t("login.server")} type="url" inputMode="url" autoComplete="url" required
            placeholder={t("login.serverPlaceholder")} value={server} onChange={(e) => setServer(e.target.value)} />
        )}
        <TextField label={t("login.email")} type="email" autoComplete={signUp ? "email" : "username"} required
          value={email} onChange={(e) => setEmail(e.target.value)} />
        <TextField label={t("login.password")} type="password" autoComplete={signUp ? "new-password" : "current-password"}
          required minLength={signUp ? 8 : undefined} maxLength={72}
          hint={signUp ? t("login.passwordHint") : undefined}
          value={password} onChange={(e) => setPassword(e.target.value)} />
        {signUp && (
          <TextField label={t("login.invite")} type="text" autoComplete="off" autoCapitalize="off" spellCheck={false} required
            hint={t("login.inviteHint")} value={invite} onChange={(e) => setInvite(e.target.value)} />
        )}
        {error && <p className="error" role="alert">{error}</p>}
        <Button type="submit" variant="primary" busy={busy}>{signUp ? t("login.signUpSubmit") : t("login.submit")}</Button>
        {!signUp && <p className="muted login__hint">{t("login.noAccount")}</p>}
        <div className="login__offline">
          <Button type="button" disabled={busy} onClick={onOffline}>{t("login.offlineButton")}</Button>
          <p className="muted login__hint">{t("login.offlineHint")}</p>
        </div>
      </form>
    </main>
  );
}
