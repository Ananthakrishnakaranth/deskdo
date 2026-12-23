import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { WebSocket } from "ws";
import { login, startServer, type Harness } from "./helpers";

// Whatever strangers on the internet send, the server must stay up. (An uncaught error fails the run.)
let h: Harness;
let port: number;
beforeAll(async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "deskdo-static-"));
  mkdirSync(path.join(dir, "assets"));
  writeFileSync(path.join(dir, "index.html"), "<html>app</html>");
  writeFileSync(path.join(dir, "assets/app-1.js"), "1");
  h = await startServer({ staticDir: dir });
  port = Number(new URL(h.baseUrl).port);
});
afterAll(() => h.stop());

const raw = (text: string) => new Promise<string>((resolve) => {
  let out = "";
  const s = net.connect(port, "127.0.0.1", () => s.write(text));
  s.on("data", (d) => (out += d));
  s.on("error", () => resolve(out));
  s.on("close", () => resolve(out));
  setTimeout(() => s.destroy(), 400);
});
const alive = async () => expect((await fetch(`${h.baseUrl}/healthz`)).status).toBe(200);

it("survives malformed addresses and cookies", async () => {
  expect(await raw("GET // HTTP/1.1\r\nHost: x\r\n\r\n")).toMatch(/^HTTP\/1.1 400/);
  await raw("GET // HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
  expect(await raw("GET /%E0%A4%A HTTP/1.1\r\nHost: x\r\n\r\n")).toMatch(/^HTTP\/1.1 400/);
  expect(await raw("GET /%00 HTTP/1.1\r\nHost: x\r\n\r\n")).toMatch(/^HTTP\/1.1 400/);
  expect((await fetch(`${h.baseUrl}/api/session`, { headers: { Cookie: "deskdo_session=%E0%A4%A" } })).status).toBe(401);
  await alive();
});

it("survives bad WebSocket messages", async () => {
  for (const data of ["x".repeat(20_000), "null", "{", "[]"]) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: "a=%E0%A4%A" } });
    ws.on("error", () => undefined);
    ws.on("open", () => ws.send(data));
    await new Promise((r) => ws.on("close", r));
  }
  await alive();
});

it("a database hiccup closes the live connection for a retry, not as signed out", async () => {
  const token = await login(h.baseUrl, "d1");
  const real = h.db.connect;
  h.db.connect = (() => Promise.reject(new Error("db down"))) as typeof real;
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    ws.on("open", () => ws.send(JSON.stringify({ type: "auth", token })));
    expect(await new Promise((r) => ws.on("close", (code) => r(code)))).toBe(1011);
  } finally {
    h.db.connect = real;
  }
  await alive();
});

it("a build file from an older version is a 404, never the page's HTML", async () => {
  expect((await fetch(`${h.baseUrl}/assets/app-1.js`)).status).toBe(200);
  const gone = await fetch(`${h.baseUrl}/assets/app-0.js`);
  expect(gone.status).toBe(404);
  expect(gone.headers.get("cache-control") ?? "").not.toMatch(/immutable/);
  expect(await (await fetch(`${h.baseUrl}/some/page`)).text()).toContain("app");
});
