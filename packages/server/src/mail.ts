import type { MailMessage, MailState } from "@deskdo/shared";
import { NO_MAIL } from "@deskdo/shared";
import { ImapFlow } from "imapflow";
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { connect } from "node:net";
import type { Db } from "./db";

export interface ImapTarget {
  host: string;
  port: number;
  secure: boolean;
}
export const GMAIL_IMAP: ImapTarget = { host: "imap.gmail.com", port: 993, secure: true };

const SHOW = 2;
/** Look at a few more than we show: "last in the mailbox" isn't always "newest" (moved emails). */
const LOOK_AT = 10;

/** A problem worth showing to the user as is. */
export class MailError extends Error {
  constructor(message: string, readonly badLogin = false) {
    super(message);
  }
}

/**
 * Shows the newest emails of one Gmail inbox. Reads over IMAP with a Google app password, in
 * read-only mode (nothing is marked as read), and only fetches sender, subject and date.
 *
 * The app password can open the whole mailbox, so it's encrypted at rest (AES-256-GCM, key derived
 * from JWT_SECRET, which isn't in the database), never returned by the API and never logged.
 */
export class Mail {
  private readonly key: Buffer;
  private cache: MailState | null = null;
  private nextCheckAt = 0;
  private checking: Promise<void> | null = null;
  /** Bumped by connect/disconnect so a check started before can't bring old data back. */
  private epoch = 0;

  constructor(
    private readonly db: Db,
    secret: string,
    private readonly imap: ImapTarget = GMAIL_IMAP,
    private readonly freshMs = 90_000,
  ) {
    this.key = Buffer.from(hkdfSync("sha256", secret, "", "deskdo-mail-v1", 32));
  }

  /** Newest emails. Waits at most `waitMs` for Gmail; after that the previous result is returned. */
  async get(waitMs = 8_000): Promise<MailState> {
    if (!this.cache) {
      const epoch = this.epoch;
      const acct = await this.account();
      if (epoch === this.epoch && !this.cache) {
        this.cache = acct ? { connected: true, email: acct.email, messages: [], checkedAt: null, error: null } : NO_MAIL;
      }
    }
    if (this.cache?.connected && Date.now() >= this.nextCheckAt) {
      this.checking ??= this.check().finally(() => { this.checking = null; });
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([this.checking, new Promise((r) => { timer = setTimeout(r, waitMs); })]);
      clearTimeout(timer);
    }
    return this.cache ?? NO_MAIL;
  }

  /** Verifies the login by reading the inbox, then stores it. */
  async connect(rawEmail: unknown, rawPassword: unknown): Promise<MailState> {
    const email = typeof rawEmail === "string" ? rawEmail.trim().toLowerCase() : "";
    // Google displays app passwords in groups of four with spaces.
    const password = typeof rawPassword === "string" ? rawPassword.replace(/\s+/g, "") : "";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) throw new MailError("Enter the full Gmail address.");
    if (!/^[a-z]{16}$/i.test(password)) {
      throw new MailError("That isn't an app password. It's 16 letters that Google creates for you, not your normal Gmail password.");
    }
    const messages = await this.read(email, password);
    await this.db.query(
      `INSERT INTO mail_account (id, email, secret, updated_at) VALUES (1, $1, $2, now())
       ON CONFLICT (id) DO UPDATE SET email = $1, secret = $2, updated_at = now()`,
      [email, this.encrypt(password)],
    );
    this.epoch++;
    this.nextCheckAt = Date.now() + this.freshMs;
    this.cache = { connected: true, email, messages, checkedAt: new Date().toISOString(), error: null };
    return this.cache;
  }

  async disconnect(): Promise<MailState> {
    await this.db.query("DELETE FROM mail_account");
    this.epoch++;
    this.nextCheckAt = 0;
    this.cache = NO_MAIL;
    return this.cache;
  }

  private async check(): Promise<void> {
    const epoch = this.epoch;
    let next: Partial<MailState>;
    let delay = this.freshMs;
    try {
      const acct = await this.account();
      if (!acct) next = NO_MAIL;
      else if (!acct.password) throw new MailError("Connect Gmail again in Settings.", true);
      else next = { connected: true, email: acct.email, messages: await this.read(acct.email, acct.password), checkedAt: new Date().toISOString(), error: null };
    } catch (e) {
      // Don't hammer Google with a login it already refused.
      if (e instanceof MailError && e.badLogin) delay = 30 * 60_000;
      next = { error: e instanceof MailError ? e.message : "Couldn't check Gmail." };
    }
    if (epoch !== this.epoch) return;
    this.nextCheckAt = Date.now() + delay;
    this.cache = { ...(this.cache ?? NO_MAIL), ...next };
  }

  private async account(): Promise<{ email: string; password: string | null } | null> {
    const { rows } = await this.db.query<{ email: string; secret: string }>("SELECT email, secret FROM mail_account WHERE id = 1");
    return rows[0] ? { email: rows[0].email, password: this.decrypt(rows[0].secret) } : null;
  }

  private async read(email: string, password: string): Promise<MailMessage[]> {
    const client = new ImapFlow({
      ...this.imap,
      doSTARTTLS: this.imap.secure ? undefined : false,
      auth: { user: email, pass: password },
      logger: false,
      connectionTimeout: 15_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
    });
    client.on("error", () => undefined); // reported through the rejected call below
    try {
      await client.connect();
      const box = await client.mailboxOpen("INBOX", { readOnly: true });
      if (!box.exists) return [];
      const found = await client.fetchAll(`${Math.max(1, box.exists - LOOK_AT + 1)}:*`, {
        uid: true, envelope: true, flags: true, internalDate: true, threadId: true,
      });
      return found
        .map((m) => ({ m, at: new Date(m.internalDate ?? m.envelope?.date ?? 0).getTime() || 0 }))
        .sort((a, b) => b.at - a.at || b.m.uid - a.m.uid)
        .slice(0, SHOW)
        .map(({ m, at }) => {
          const from = m.envelope?.from?.[0];
          return {
            id: String(m.uid),
            from: tidy(from?.name || from?.address, 80) || "Unknown sender",
            subject: tidy(m.envelope?.subject, 200) || "(no subject)",
            date: new Date(at).toISOString(),
            unread: !m.flags?.has("\\Seen"),
            url: gmailUrl(email, m.threadId),
          };
        });
    } catch (e) {
      if ((e as { authenticationFailed?: boolean }).authenticationFailed) {
        throw new MailError("Gmail refused the sign-in. Check the address and create a new app password.", true);
      }
      console.warn(`mail: check failed (${(e as { code?: string }).code ?? (e as Error).name})`); // never the address
      throw new MailError("Couldn't reach Gmail. It will be tried again.");
    } finally {
      client.close();
    }
  }

  private encrypt(text: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, iv);
    const ct = Buffer.concat([c.update(text, "utf8"), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64");
  }

  /** Null if JWT_SECRET has changed since (then Gmail has to be connected again). */
  private decrypt(stored: string): string | null {
    try {
      const b = Buffer.from(stored, "base64");
      const d = createDecipheriv("aes-256-gcm", this.key, b.subarray(0, 12), { authTagLength: 16 });
      d.setAuthTag(b.subarray(12, 28));
      return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8");
    } catch {
      return null;
    }
  }
}

/** Logs once at startup whether this host's network lets us reach Gmail at all (some block mail ports). */
export function logReachability(imap: ImapTarget = GMAIL_IMAP): void {
  const s = connect({ host: imap.host, port: imap.port, timeout: 10_000 });
  const done = (result: string) => { console.log(`mail: ${imap.host}:${imap.port} ${result}`); s.destroy(); };
  s.once("connect", () => done("reachable")).once("timeout", () => done("timed out")).once("error", (e: NodeJS.ErrnoException) => done(`unreachable (${e.code})`));
}

/** Header text comes from strangers: single line, no control or text-direction characters. */
function tidy(s: string | undefined, max: number): string {
  return (s ?? "").replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

function gmailUrl(email: string, threadId: string | undefined): string {
  const base = `https://mail.google.com/mail/?authuser=${encodeURIComponent(email)}`;
  return threadId && /^\d+$/.test(threadId) ? `${base}#all/${BigInt(threadId).toString(16)}` : `${base}#inbox`;
}
