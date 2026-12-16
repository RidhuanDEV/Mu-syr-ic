import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Button } from "../../components/ui/Button";
import { TextField } from "../../components/ui/TextField";
import { useI18n } from "../../lib/i18n";
import { errorText } from "../../lib/load";
import { login, onSessionExpired, sessionStatus, type Session } from "../../lib/remote";

// Server mode only: shows the sign-in form until the Rust side holds a session, and again when it expires.
// The password goes straight to Rust (remote_login) and is never stored; Rust keeps the refresh token.

type Gate = { state: "checking" } | { state: "signedOut"; session: Session | null } | { state: "signedIn" };

export function ServerGate({ children }: { children: ReactNode }) {
  const [gate, setGate] = useState<Gate>({ state: "checking" });

  useEffect(() => {
    let alive = true;
    sessionStatus()
      .then((session) => alive && setGate(session.logged_in ? { state: "signedIn" } : { state: "signedOut", session }))
      .catch(() => alive && setGate({ state: "signedOut", session: null }));
    const stop = onSessionExpired(() => setGate({ state: "signedOut", session: null }));
    return () => {
      alive = false;
      stop();
    };
  }, []);

  if (gate.state === "signedIn") return <>{children}</>;
  if (gate.state === "checking") return <CheckingView />;
  return <LoginView lastSession={gate.session} onSignedIn={() => setGate({ state: "signedIn" })} />;
}

function CheckingView() {
  const { t } = useI18n();
  return <main className="login"><p className="muted" role="status">{t("login.checking")}</p></main>;
}

function LoginView({ lastSession, onSignedIn }: { lastSession: Session | null; onSignedIn: () => void }) {
  const { t, engine } = useI18n();
  const [server, setServer] = useState(lastSession?.server ?? "");
  const [email, setEmail] = useState(lastSession?.email ?? "");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await login(server, email, password);
      setPassword("");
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
        <h1 id="login-title">{t("login.title")}</h1>
        <p className="muted">{t("login.intro")}</p>
        <TextField label={t("login.server")} type="url" inputMode="url" autoComplete="url" required
          placeholder={t("login.serverPlaceholder")} value={server} onChange={(e) => setServer(e.target.value)} />
        <TextField label={t("login.email")} type="email" autoComplete="username" required
          value={email} onChange={(e) => setEmail(e.target.value)} />
        <TextField label={t("login.password")} type="password" autoComplete="current-password" required
          value={password} onChange={(e) => setPassword(e.target.value)} />
        {error && <p className="error" role="alert">{error}</p>}
        <Button type="submit" variant="primary" busy={busy}>{t("login.submit")}</Button>
        <p className="muted login__hint">{t("login.noAccount")}</p>
      </form>
    </main>
  );
}
