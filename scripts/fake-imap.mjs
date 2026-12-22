// A tiny stand-in for Gmail's IMAP server, for automated tests only.
//   node scripts/fake-imap.mjs 11143      (login: any address, password "abcdabcdabcdabcd")
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";

export const FAKE_PASSWORD = "abcdabcdabcdabcd";
export const defaultMails = () => [
  { uid: 11, from: "Old Sender", subject: "Oldest one", date: "01-Dec-2026 08:00:00 +0000", seen: true, thread: "255" },
  { uid: 12, from: "College Office", subject: "Exam timetable", date: "21-Dec-2026 09:30:00 +0000", seen: true, thread: "4096" },
  { uid: 13, from: "GitHub", subject: "=?UTF-8?Q?Build_passed_=E2=9C=93?=", date: "22-Dec-2026 07:15:00 +0000", seen: false, thread: "65535" },
];

export function startFakeImap(port = 0, mails = defaultMails()) {
  const state = { mails, logins: 0, commands: [], stall: false, reject: false };
  const open = new Set();
  const server = createServer((sock) => {
    open.add(sock);
    sock.on("close", () => open.delete(sock));
    let buf = "";
    sock.on("error", () => {});
    sock.write("* OK [CAPABILITY IMAP4rev1 X-GM-EXT-1] Fake Gimap ready\r\n");
    sock.on("data", (d) => {
      buf += d.toString("latin1");
      for (let i; (i = buf.indexOf("\r\n")) >= 0; ) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (!state.stall) handle(line);
      }
    });
    function handle(line) {
      const [tag, rawCmd = "", ...rest] = line.split(" ");
      const cmd = rawCmd.toUpperCase();
      const args = rest.join(" ");
      state.commands.push(cmd === "UID" ? `UID ${rest[0]}` : cmd);
      const ok = (t = "done") => sock.write(`${tag} OK ${t}\r\n`);
      if (cmd === "CAPABILITY") { sock.write("* CAPABILITY IMAP4rev1 X-GM-EXT-1\r\n"); return ok(); }
      if (cmd === "LOGIN" || cmd === "AUTHENTICATE") {
        state.logins++;
        const given = cmd === "LOGIN" ? args : Buffer.from(rest[1] ?? "", "base64").toString();
        return given.includes(FAKE_PASSWORD) && !state.reject ? ok("[CAPABILITY IMAP4rev1 X-GM-EXT-1] in") : sock.write(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)\r\n`);
      }
      if (cmd === "LIST" || cmd === "LSUB") { sock.write(`* ${cmd} (\\HasNoChildren) "/" "INBOX"\r\n`); return ok(); }
      if (cmd === "SELECT" || cmd === "EXAMINE") {
        sock.write(`* FLAGS (\\Seen)\r\n* ${state.mails.length} EXISTS\r\n* 0 RECENT\r\n* OK [UIDVALIDITY 1] ok\r\n* OK [UIDNEXT 99] ok\r\n`);
        return ok(cmd === "EXAMINE" ? "[READ-ONLY] ok" : "[READ-WRITE] ok");
      }
      if (cmd === "FETCH") {
        const q = (s) => `"${s.replace(/["\\]/g, "\\$&")}"`;
        state.mails.forEach((m, i) => sock.write(
          `* ${i + 1} FETCH (UID ${m.uid} X-GM-THRID ${m.thread} FLAGS (${m.seen ? "\\Seen" : ""}) INTERNALDATE "${m.date}" ` +
          `ENVELOPE ("Tue, 22 Dec 2026 07:15:00 +0000" ${q(m.subject)} ((${q(m.from)} NIL "someone" "example.com")) NIL NIL NIL NIL NIL NIL "<x@example.com>"))\r\n`));
        return ok();
      }
      if (cmd === "LOGOUT") { sock.write("* BYE\r\n"); ok(); return sock.end(); }
      ok();
    }
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve({ port: server.address().port, state, stop: () => new Promise((r) => { server.close(r); open.forEach((s) => s.destroy()); }) })));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const s = await startFakeImap(Number(process.argv[2] ?? 11143));
  console.log(`fake IMAP on 127.0.0.1:${s.port}`);
}
