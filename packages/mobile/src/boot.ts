import { createHttpTransport, MailClient, SyncEngine } from "@deskdo/shared";
import { IdbStore } from "./idbStore";
import { reloadOnUpdate } from "./update";

/**
 * Whether we know if this browser has a session:
 *  - "signed-in": the hint is set, sync is running.
 *  - "unknown": still checking, or the server couldn't be reached (asleep/offline). Not a reason to
 *    show the sign-in form.
 *  - "signed-out": the server answered and there is no session: show the sign-in form.
 */
export type SessionState = "signed-in" | "unknown" | "signed-out";

export interface SessionProbe {
  get(): SessionState;
  subscribe(fn: () => void): () => void;
  /** Ask the server again (on start, when back online, and when the Android app signs us in). */
  check(): void;
  markSignedIn(): void;
}

export interface AppContext {
  engine: SyncEngine;
  store: IdbStore;
  mail: MailClient;
  session: SessionProbe;
}

// Non-secret hint so we can start syncing immediately when opened offline. The session itself is an
// httpOnly cookie that JavaScript can't read.
export const SIGNED_IN_KEY = "deskdo.signedIn";

function readHint(): boolean {
  try {
    return localStorage.getItem(SIGNED_IN_KEY) === "1";
  } catch {
    return false;
  }
}
function writeHint(on: boolean): void {
  try {
    if (on) localStorage.setItem(SIGNED_IN_KEY, "1");
    else localStorage.removeItem(SIGNED_IN_KEY);
  } catch {
    /* storage unavailable: we'll just re-check next time */
  }
}

function createSessionProbe(engine: SyncEngine, mail: MailClient): SessionProbe {
  let state: SessionState = readHint() ? "signed-in" : "unknown";
  let inFlight = false;
  const listeners = new Set<() => void>();
  const set = (s: SessionState) => {
    if (s === state) return;
    state = s;
    listeners.forEach((l) => l());
  };
  const startSync = () => {
    engine.setTransport(createHttpTransport({ baseUrl: "" }));
    mail.start({ baseUrl: "" });
  };

  return {
    get: () => state,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    markSignedIn() {
      writeHint(true);
      set("signed-in");
      startSync();
    },
    check() {
      if (state === "signed-in" || inFlight) return;
      inFlight = true;
      // Never block the UI on this: the free server can take a minute to wake up.
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 20_000);
      fetch("/api/session", { cache: "no-store", signal: ctl.signal })
        .then((res) => {
          if (res.ok) this.markSignedIn();
          else if (res.status === 401) set("signed-out");
        })
        .catch(() => {
          /* asleep or offline: stay "unknown" and try again later */
        })
        .finally(() => {
          clearTimeout(timer);
          inFlight = false;
        });
    },
  };
}

export async function boot(): Promise<AppContext> {
  const store = await IdbStore.open();
  const engine = new SyncEngine(store);
  await engine.init(); // local data only: the list is shown before any network request
  reloadOnUpdate(() => engine.whenPersisted());
  const mail = new MailClient();
  const session = createSessionProbe(engine, mail);
  if (session.get() === "signed-in") session.markSignedIn();
  else session.check();

  reportToAndroidWidget(engine);

  // Mobile networks come and go: react to the OS's connectivity and foreground signals.
  const wake = () => {
    engine.kick();
    session.check();
    void mail.refresh();
  };
  addEventListener("online", () => {
    engine.kick(true); // network changed: the old socket may be dead
    session.check();
  });
  addEventListener("offline", () => engine.markOffline());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") wake();
  });
  addEventListener("pageshow", wake);
  // Sent by the Android app once it has handed its sign-in over to this page.
  addEventListener("deskdo-session", wake);
  return { engine, store, mail, session };
}

/**
 * Inside the Android app, the page can update the home-screen widget directly (the app exposes
 * window.DeskDoAndroid). We send the list whenever it changes while connected, so the widget shows
 * changes from this phone and live changes from the laptop at once. Not present in a browser.
 */
function reportToAndroidWidget(engine: SyncEngine): void {
  const bridge = (globalThis as { DeskDoAndroid?: { onItemsChanged(json: string): void } }).DeskDoAndroid;
  if (!bridge) return;
  let lastItems: unknown = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  engine.subscribe((s) => {
    // Only report data we got from the server in this session; a stale local copy must not
    // overwrite what the widget fetched itself.
    if (s.status !== "online" || s.items === lastItems) return;
    lastItems = s.items;
    clearTimeout(timer);
    timer = setTimeout(() => {
      const items = s.items.map((i) => ({ id: i.id, text: i.text, done: i.done, position: i.position }));
      try {
        bridge.onItemsChanged(JSON.stringify(items));
      } catch {
        /* older app version without the bridge method */
      }
    }, 200);
  });
}
