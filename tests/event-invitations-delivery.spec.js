"use strict";

// AN EVENT'S INVITATIONS LIST: RE-SEND MAILS THE INVITATION ONCE
// (routes/invitations.js POST /api/admin/competitions/:id/invitations/:key/resend).
//
// WHY THIS FILE SPAWNS ITS OWN SERVER: the shared test server's relay is a dead
// port by design, so no mail there is delivered or readable. This server points
// at a capturing relay (tests/smtp-capture.js), and each count below is of the
// mails that arrived.
//
//   * the invitation's first mail, then one Re-send: exactly two mails, the
//     second carrying the SAME registration link (one mail builder,
//     `renderInvitationMail`), and the list says it was delivered (waiting);
//   * a second Re-send at once is refused (409 `invitation_resend_too_soon`) and
//     nothing more arrives; the CONTROL is the same press once the ten minutes
//     have passed, which mails a third;
//   * an address that opted out is never mailed by Re-send (no fourth mail).
// The scope, cancel and claim-door locks are tests/event-invitations.api.spec.js.

const { test, expect, guardFixedPortSpec } = require("./isolated-test");
const { PORT_BASE } = require("./helpers");
const { startSmtpCapture, decodeQuotedPrintable } = require("./smtp-capture");
const { readySpawnedServer } = require("./spawned-server");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const PORT = PORT_BASE + 107;
const BASE = `http://127.0.0.1:${PORT}`;

let smtp, child, childClosed, childOut = "", dataDir, uploadsDir, sa;

function client() {
  const jar = [];
  const call = async (method, p, data, headers = {}) => {
    const r = await fetch(BASE + p, {
      method,
      headers: { "content-type": "application/json", ...(jar.length ? { cookie: jar.join("; ") } : {}), ...headers },
      body: data === undefined ? undefined : JSON.stringify(data),
      redirect: "manual",
    });
    for (const c of (r.headers.getSetCookie ? r.headers.getSetCookie() : [])) {
      const kv = c.split(";")[0], k = kv.split("=")[0];
      const i = jar.findIndex(x => x.startsWith(k + "="));
      if (i >= 0) jar[i] = kv; else jar.push(kv);
    }
    const t = await r.text();
    let body = t; try { body = JSON.parse(t); } catch (_) {}
    return { status: r.status, body, text: t };
  };
  return {
    get: (p) => call("GET", p),
    async post(p, d) { return call("POST", p, d, { "x-csrf-token": (await call("GET", "/api/csrf-token")).body.csrfToken }); },
  };
}
function sql(fn, readonly = true) {
  const Database = require("better-sqlite3");
  const db = new Database(path.join(dataDir, "hackathon.db"), readonly ? { readonly: true } : {});
  try { return fn(db); } finally { db.close(); }
}
const fp = (id) => "if_" + crypto.createHash("sha256").update(String(id)).digest("hex").slice(0, 12);
const mailsTo = (email) => smtp.messages.filter(m => (m.rcptTo || []).some(a => a.toLowerCase() === email.toLowerCase()));
const linksIn = (m) => [...new Set([...decodeQuotedPrintable(m.raw.replace(/\r\n\.\./g, "\r\n.")).matchAll(/register\?invitation=([0-9a-f-]{36})/g)].map(x => x[1]))];

test.beforeAll(async () => {
  test.setTimeout(120_000);
  smtp = await startSmtpCapture();
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "invdelivery-"));
  uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), "invdelivery-up-"));
  const spawnedAt = Date.now();
  child = spawn(process.execPath, ["server.js"], {
    cwd: path.resolve(__dirname, ".."),
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: "test",
      PORT: String(PORT), DATA_DIR: dataDir, UPLOADS_DIR: uploadsDir, BASE_URL: BASE,
      SMTP_HOST: "127.0.0.1", SMTP_PORT: String(smtp.port), SMTP_ALLOW_PLAINTEXT: "1",
      SUPERADMIN_PASSWORD_QUIET: "1", RATE_LIMIT_DISABLED: "1", LOG_CONSOLE_MIRROR: "0",
      NODE_OPTIONS: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  childClosed = new Promise(r => child.once("close", r));
  child.stdout.on("data", d => { childOut += d; });
  child.stderr.on("data", d => { childOut += d; });
  const superPass = await readySpawnedServer({ base: BASE, child, dataDir, spawnedAt, output: () => childOut });
  sa = client();
  const li = await sa.post("/api/login", { username: "superadmin", password: superPass });
  expect(li.status, `superadmin login: ${li.text}`).toBe(200);
});

test.afterAll(async () => {
  try { child && child.kill("SIGKILL"); } catch (_) {}
  if (childClosed) await Promise.race([childClosed, new Promise(r => setTimeout(r, 10_000))]);
  for (let i = 0; i < 60; i++) {
    try { await fetch(`${BASE}/api/config`); } catch (_) { break; }
    await new Promise(r => setTimeout(r, 100));
  }
  try { smtp && await smtp.close(); } catch (_) {}
  for (const d of [dataDir, uploadsDir]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} }
});

// This spec binds a fixed SPAWNER_OFFSETS port: see guardFixedPortSpec.
test.beforeEach(() => guardFixedPortSpec());

test("Re-send mails the same invitation once, waits ten minutes before another, and never mails an opted-out address", async () => {
  const c = await sa.post("/api/admin/competitions", { name: `Inv delivery ${Date.now()}`, start_time: new Date(Date.now() - 60_000).toISOString(), duration_minutes: 600, event_kind: "tournament" });
  expect(c.status, c.text).toBe(200);
  const compId = c.body.competition?.id || c.body.id;
  const email = `invd-${Date.now()}@acme.com`;
  const inv = await sa.post("/api/admin/invitations", { emails: [email], competitionIds: [compId] });
  expect(inv.status, inv.text).toBe(200);
  await expect.poll(() => mailsTo(email).length, { message: "the invitation's first mail arrived" }).toBe(1);
  const id = sql(db => db.prepare("SELECT id FROM invitations WHERE email=?").get(email)).id;
  expect(linksIn(mailsTo(email)[0])).toEqual([id]);
  const resend = () => sa.post(`/api/admin/competitions/${compId}/invitations/${fp(id)}/resend`, {});
  const rewind = () => sql(db => db.prepare("UPDATE invitations SET last_sent_at=? WHERE id=?").run(new Date(Date.now() - 11 * 60_000).toISOString(), id), false);

  rewind();
  const r1 = await resend();
  expect(r1.status, r1.text).toBe(200);
  expect(r1.body).toMatchObject({ ok: true, sent: true });
  await expect.poll(() => mailsTo(email).length, { message: "exactly one more mail" }).toBe(2);
  expect(linksIn(mailsTo(email)[1]), "the same registration link").toEqual([id]);
  const row = (await sa.get(`/api/admin/competitions/${compId}/invitations`)).body.invitations.find(x => x.email === email);
  expect(row.status, "delivered: waiting").toBe("waiting");

  const r2 = await resend();
  expect(r2.status, r2.text).toBe(409);
  expect(r2.body.code).toBe("invitation_resend_too_soon");
  await new Promise(r => setTimeout(r, 500));
  expect(mailsTo(email).length, "the refused press mailed nothing").toBe(2);

  // CONTROL: the same press once ten minutes have passed.
  rewind();
  const r3 = await resend();
  expect(r3.body).toMatchObject({ ok: true, sent: true });
  await expect.poll(() => mailsTo(email).length).toBe(3);

  // Opted out: nothing is sent, whatever the clock says.
  rewind();
  sql(db => db.prepare("INSERT INTO unsubscribed_emails (email, unsubscribed_at) VALUES (?,?)").run(email, new Date().toISOString()), false);
  const r4 = await resend();
  expect(r4.body).toMatchObject({ ok: true, sent: false, reason: "unsubscribed" });
  await new Promise(r => setTimeout(r, 500));
  expect(mailsTo(email).length, "no mail to an opted-out address").toBe(3);
});
