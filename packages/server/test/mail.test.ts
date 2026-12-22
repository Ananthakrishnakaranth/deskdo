import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MailClient, type MailState } from "@deskdo/shared";
// @ts-expect-error plain JS helper shared with the end-to-end tests
import { defaultMails, FAKE_PASSWORD, startFakeImap } from "../../../scripts/fake-imap.mjs";
import { Mail } from "../src/mail";
import { login, startServer, type Harness } from "./helpers";

let h: Harness;
let imap: { port: number; state: { mails: ReturnType<typeof defaultMails>; logins: number; commands: string[]; stall: boolean; reject: boolean }; stop(): Promise<void> };
let token: string;
const target = () => ({ host: "127.0.0.1", port: imap.port, secure: false });
beforeAll(async () => {
  imap = await startFakeImap();
  h = await startServer({ imap: target() });
  token = await login(h.baseUrl, "d1");
});
afterAll(async () => { await h.stop(); await imap.stop(); });
const call = (path: string, body?: unknown, auth = `Bearer ${token}`) =>
  fetch(h.baseUrl + path, { method: body ? "POST" : "GET", headers: { Authorization: auth, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
beforeEach(async () => {
  Object.assign(imap.state, { mails: defaultMails(), logins: 0, commands: [], stall: false, reject: false });
  await call("/api/mail/disconnect", {});
});

describe("Gmail at the top of the widgets", () => {
  it("needs a DeskDo sign-in", async () => {
    expect((await call("/api/mail", undefined, "Bearer nope")).status).toBe(401);
    expect((await call("/api/mail/connect", { email: "a@gmail.com", appPassword: FAKE_PASSWORD }, "Bearer nope")).status).toBe(401);
  });

  it("connects with an app password typed with spaces and returns the 2 newest emails, newest first", async () => {
    expect(await (await call("/api/mail")).json()).toMatchObject({ connected: false, messages: [] });
    const res = await call("/api/mail/connect", { email: " Me@Gmail.com ", appPassword: "abcd abcd abcd abcd" });
    expect(res.status).toBe(200);
    const s = (await res.json()) as MailState;
    expect(s).toMatchObject({ connected: true, email: "me@gmail.com", error: null });
    expect(s.messages.map((m) => [m.from, m.subject, m.unread])).toEqual([["GitHub", "Build passed ✓", true], ["College Office", "Exam timetable", false]]);
    expect(s.messages[0]!.url).toBe("https://mail.google.com/mail/?authuser=me%40gmail.com#all/ffff");
    // Opened read-only, so nothing gets marked as read.
    expect(imap.state.commands).toContain("EXAMINE");
    expect(imap.state.commands).not.toContain("SELECT");
  });

  it("stores the app password encrypted and never returns it", async () => {
    await call("/api/mail/connect", { email: "me@gmail.com", appPassword: FAKE_PASSWORD });
    const { rows } = await h.db.query("SELECT * FROM mail_account");
    expect(JSON.stringify(rows)).not.toContain(FAKE_PASSWORD);
    expect(Buffer.from(rows[0].secret, "base64").toString("latin1")).not.toContain(FAKE_PASSWORD);
    expect(await (await call("/api/mail")).text()).not.toContain(FAKE_PASSWORD);
  });

  it("explains a refused login and a normal password, and saves nothing", async () => {
    const wrong = await call("/api/mail/connect", { email: "me@gmail.com", appPassword: "zzzzzzzzzzzzzzzz" });
    expect(wrong.status).toBe(422);
    expect(((await wrong.json()) as { error: string }).error).toMatch(/refused/);
    const normal = await call("/api/mail/connect", { email: "me@gmail.com", appPassword: "MyPassword123" });
    expect(((await normal.json()) as { error: string }).error).toMatch(/16 letters/);
    expect((await h.db.query("SELECT 1 FROM mail_account")).rowCount).toBe(0);
  });

  it("survives a restart, picks up new mail, and shares one check between devices", async () => {
    await call("/api/mail/connect", { email: "me@gmail.com", appPassword: FAKE_PASSWORD });
    imap.state.mails.push({ uid: 14, from: "Amma", subject: "Call me", date: "22-Dec-2026 08:00:00 +0000", seen: false, thread: "7" });
    imap.state.logins = 0;
    const restarted = new Mail(h.db, h.cfg.jwtSecret, target());
    const [a, b] = await Promise.all([restarted.get(), restarted.get()]);
    expect(a.messages.map((m) => m.from)).toEqual(["Amma", "GitHub"]);
    expect(b).toEqual(a);
    await restarted.get();
    expect(imap.state.logins).toBe(1);
  });

  it("a slow Gmail returns the previous emails instead of blocking", async () => {
    await call("/api/mail/connect", { email: "me@gmail.com", appPassword: FAKE_PASSWORD });
    const m = new Mail(h.db, h.cfg.jwtSecret, target(), 0);
    expect((await m.get()).messages).toHaveLength(2);
    imap.state.stall = true;
    const t = Date.now();
    expect((await m.get(200)).messages).toHaveLength(2);
    expect(Date.now() - t).toBeLessThan(1500);
  });

  it("a revoked app password is reported, keeps the last emails, and isn't retried over and over", async () => {
    await call("/api/mail/connect", { email: "me@gmail.com", appPassword: FAKE_PASSWORD });
    const m = new Mail(h.db, h.cfg.jwtSecret, target(), 0);
    await m.get();
    imap.state.reject = true;
    imap.state.logins = 0;
    const s = await m.get();
    expect(s.error).toMatch(/refused/);
    expect(s.messages).toHaveLength(2);
    await m.get();
    expect(imap.state.logins).toBe(1);
  });

  it("asks to connect again if the server secret changed", async () => {
    await call("/api/mail/connect", { email: "me@gmail.com", appPassword: FAKE_PASSWORD });
    const other = new Mail(h.db, "a different server secret, 32+ characters", target(), 0);
    imap.state.logins = 0;
    expect((await other.get()).error).toMatch(/Connect Gmail again/);
    await other.get();
    expect(imap.state.logins).toBe(0);
  });

  it("client: connect, poll and disconnect", async () => {
    const c = new MailClient();
    c.start({ baseUrl: h.baseUrl, getToken: async () => token, pollMs: 50 });
    await c.connect("me@gmail.com", FAKE_PASSWORD);
    expect(c.getState().messages).toHaveLength(2);
    await expect(c.connect("me@gmail.com", "zzzzzzzzzzzzzzzz")).rejects.toThrow(/refused/);
    await c.disconnect();
    await new Promise((r) => setTimeout(r, 200));
    expect(c.getState()).toMatchObject({ connected: false, messages: [] });
    c.start(null);
  });
});
