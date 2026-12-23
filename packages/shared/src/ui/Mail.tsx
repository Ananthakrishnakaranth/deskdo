import { useState, useSyncExternalStore, type FormEvent } from "react";
import type { MailClient } from "../mail";

export function useMail(mail: MailClient) {
  return useSyncExternalStore(mail.subscribe, mail.getState);
}

/** The newest emails, at the top of the card. Renders nothing until a Gmail account is connected. */
export function MailStrip({ mail }: { mail: MailClient }) {
  const s = useMail(mail);
  if (!s.connected) return null;
  return (
    <section className="dd-mail" aria-label={`Latest emails, ${s.email}`}>
      {s.messages.map((m) => (
        <a key={m.id} className={`dd-mail-row${m.unread ? " dd-unread" : ""}`} href={m.url} target="_blank" rel="noreferrer"
          title={`${m.from}\n${m.subject}\nClick to open in Gmail`}>
          <span className="dd-mail-from">{m.from}</span>
          <span className="dd-mail-subject">{m.subject}</span>
          <time className="dd-mail-time" dateTime={m.date}>{shortTime(m.date)}</time>
        </a>
      ))}
      {s.error ? <p className="dd-mail-note">{s.error}</p> : s.messages.length === 0 && <p className="dd-mail-note">{s.checkedAt ? "Inbox is empty" : "Checking Gmail…"}</p>}
    </section>
  );
}

/** "14:05" today, "21 Dec" before that. */
export function shortTime(iso: string, now = new Date()): string {
  const d = new Date(iso);
  return d.toDateString() === now.toDateString()
    ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString([], { day: "numeric", month: "short" });
}

const NOT_APP_PASSWORD =
  "That isn't an app password. Click the blue \"app password\" link above, create one, and paste the 16 letters Google shows. Your normal Gmail or DeskDo password won't work here.";

/** Connect / disconnect form. The two apps style the elements through their own settings CSS. */
export function MailSettings({ mail }: { mail: MailClient }) {
  const s = useMail(mail);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (job: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await job();
      setPassword("");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const problem = error ?? s.error;
  if (s.connected) {
    return (
      <section className="dd-mail-settings" aria-label="Gmail">
        <h3>Gmail</h3>
        <p>Showing the 2 newest emails of <b>{s.email}</b>.</p>
        {problem && <p className="dd-mail-problem" role="alert">{problem}</p>}
        {confirming ? (
          <>
            <p className="dd-mail-problem">Remove Gmail from all your devices? To connect again you'll need a new app password.</p>
            <button type="button" className="btn primary" onClick={() => setConfirming(false)}>Keep Gmail</button>
            <button type="button" className="btn" disabled={busy} onClick={() => void run(async () => { await mail.disconnect(); setConfirming(false); })}>Yes, disconnect</button>
          </>
        ) : (
          <button type="button" className="btn" onClick={() => setConfirming(true)}>Disconnect Gmail</button>
        )}
      </section>
    );
  }
  return (
    <form className="dd-mail-settings" aria-label="Gmail" onSubmit={(e: FormEvent) => { e.preventDefault(); void run(async () => {
      if (!/^[a-z]{16}$/i.test(password.replace(/\s+/g, ""))) throw new Error(NOT_APP_PASSWORD);
      await mail.connect(email, password);
    }); }}>
      <h3>Gmail</h3>
      <p className="hint">
        Show your 2 newest emails on both widgets. Create an{" "}
        <a href="https://myaccount.google.com/apppasswords" target="_blank" rel="noreferrer">app password</a> in your Google account (needs 2-Step Verification) and paste it here.
      </p>
      <label>
        Gmail address
        <input type="email" autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} required />
      </label>
      <label>
        App password (16 letters)
        {/* Not type="password": browsers fill those with a saved password, which never works here. The CSS hides the letters. */}
        <input type="text" className="dd-secret" name="gmail-app-password" autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
          placeholder="Paste it from Google" value={password} onChange={(e) => setPassword(e.target.value)} required />
      </label>
      {problem && <p className="dd-mail-problem" role="alert">{problem}</p>}
      <button type="submit" className="btn primary" disabled={busy}>{busy ? "Checking…" : "Connect Gmail"}</button>
    </form>
  );
}
