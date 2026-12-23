const CHECK_EVERY_MS = 15 * 60_000;

/**
 * Show a new version as soon as it's there. The service worker answers from its saved copy first, so
 * after an update the page would otherwise keep showing the old version until it's reloaded twice.
 *
 * The new worker takes over by itself (registerType "autoUpdate"); when it does, reload once. Not
 * while something is typed in a field: that would lose it. `beforeReload` finishes saving to disk.
 */
export function reloadOnUpdate(beforeReload: () => Promise<void>): void {
  const sw = navigator.serviceWorker;
  if (!sw) return;

  // First visit: the worker taking control of a page that had none isn't an update.
  if (sw.controller) {
    let waiting = false;
    const reloadWhenIdle = async () => {
      const typing = [...document.querySelectorAll("input")].some((i) => i.type !== "checkbox" && i.value !== "");
      if (typing) return void setTimeout(() => void reloadWhenIdle(), 3000);
      await beforeReload().catch(() => undefined);
      location.reload();
    };
    sw.addEventListener("controllerchange", () => {
      if (waiting) return;
      waiting = true;
      void reloadWhenIdle();
    });
  }

  // An installed app can stay open for days without a page load, which is when browsers check.
  let checkedAt = Date.now();
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible" || Date.now() - checkedAt < CHECK_EVERY_MS) return;
    checkedAt = Date.now();
    void sw.getRegistration().then((r) => r?.update()).catch(() => undefined);
  });
}
