import { UnauthorizedError } from "./sync/transport";

/** One email as shown at the top of the widgets. Never contains the body. */
export interface MailMessage {
  id: string;
  from: string;
  subject: string;
  /** ISO 8601 */
  date: string;
  unread: boolean;
  /** Opens this email in Gmail, signed in to the right account. */
  url: string;
}

export interface MailState {
  connected: boolean;
  email: string | null;
  messages: MailMessage[];
  /** When the server last read the inbox successfully. */
  checkedAt: string | null;
  /** Why the newest check failed, in words for the user. `messages` then holds the previous result. */
  error: string | null;
}

export const NO_MAIL: MailState = { connected: false, email: null, messages: [], checkedAt: null, error: null };

export interface MailClientOptions {
  baseUrl: string;
  /** Desktop: bearer token. Omit in the web app (uses its session cookie). */
  getToken?: () => Promise<string | null>;
  pollMs?: number;
}

/**
 * Keeps the newest emails up to date by asking our server every couple of minutes. Separate from the
 * sync engine on purpose: a mail problem must never affect the to-do list.
 */
export class MailClient {
  private state: MailState = NO_MAIL;
  private opts: MailClientOptions | null = null;
  private timer: ReturnType<typeof setInterval> | undefined;
  private soon: ReturnType<typeof setTimeout> | undefined;
  private generation = 0;
  private listeners = new Set<() => void>();

  getState = (): MailState => this.state;
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  /** Start for a signed-in session, or stop and forget everything with `null`. */
  start(opts: MailClientOptions | null): void {
    this.generation++;
    clearInterval(this.timer);
    clearTimeout(this.soon);
    this.timer = undefined;
    this.opts = opts;
    if (!opts) return this.set(NO_MAIL);
    this.timer = setInterval(() => void this.refresh(), opts.pollMs ?? 120_000);
    void this.refresh();
  }

  /** Quietly keeps the last known emails if the server can't be reached. */
  async refresh(): Promise<void> {
    const gen = this.generation;
    try {
      const next = await this.request("/api/mail", "GET");
      if (gen !== this.generation) return;
      // A server that just restarted may not have read the inbox yet: keep showing what we had.
      const prev = this.state;
      const pending = next.connected && next.checkedAt === null;
      this.set(pending && prev.email === next.email ? { ...next, messages: prev.messages, checkedAt: prev.checkedAt } : next);
      if (pending && !next.error) {
        clearTimeout(this.soon);
        this.soon = setTimeout(() => void this.refresh(), 10_000);
      }
    } catch (e) {
      if (e instanceof UnauthorizedError && gen === this.generation) this.set(NO_MAIL);
    }
  }

  /** Throws an Error with a user-readable message if Gmail refuses. */
  async connect(email: string, appPassword: string): Promise<void> {
    this.generation++; // a refresh already under way must not overwrite the result
    this.set(await this.request("/api/mail/connect", "POST", { email, appPassword }));
  }

  async disconnect(): Promise<void> {
    this.generation++;
    this.set(await this.request("/api/mail/disconnect", "POST", {}));
  }

  private set(s: MailState): void {
    this.state = s;
    this.listeners.forEach((l) => l());
  }

  private async request(path: string, method: "GET" | "POST", body?: unknown): Promise<MailState> {
    const o = this.opts;
    if (!o) throw new Error("Sign in to DeskDo first.");
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const token = o.getToken ? await o.getToken() : null;
    if (token) headers.Authorization = `Bearer ${token}`;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 45_000);
    try {
      const res = await fetch(o.baseUrl.replace(/\/+$/, "") + path, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body),
        credentials: o.getToken ? "omit" : "same-origin", cache: "no-store", signal: ctl.signal,
      });
      if (res.status === 401) throw new UnauthorizedError();
      const data = (await res.json().catch(() => ({}))) as MailState & { error?: string };
      if (!res.ok) throw new Error(data.error ?? `Server answered HTTP ${res.status}`);
      return data;
    } catch (e) {
      if (ctl.signal.aborted || e instanceof TypeError) throw new Error("Can't reach the DeskDo server. Try again in a minute.");
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }
}
