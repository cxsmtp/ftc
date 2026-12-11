"use strict";

// BULK CERTIFICATE RE-SEND (owner decision, 10 Dec 2026):
// POST /api/admin/competitions/:id/certificates/resend-bulk.
//
// Held here, by value, through a real capturing relay (tests/smtp-capture.js):
//   * scope `unsent` re-sends exactly the live certificates whose email was not
//     delivered (failed, unknown, never sent) and skips, by reason, a holder whose
//     account is blocked, one who opted out and one whose send is in flight; a
//     delivered certificate is not mailed again;
//   * scope `selected` re-sends the named holders' certificates (deduplicated),
//     counting a revoked certificate and an unknown id as `no_certificate`, and a
//     certificate revoked while its PDF rendered as `certificate_revoked`;
//   * every send is recorded as one Resend is (`certificate_emailed`, via
//     "resend", with the request context; `email_sent`);
//   * the refusals: a bad scope, userIds on `unsent`, over the per-request limit;
//     a second bulk re-send while one runs (409); past the 10 s deadline the
//     answer says what is still sending (`deferred`, `emailsDeferred`);
//   * scope: an organiser of another event is refused (403) and mails nobody,
//     beside a superadmin control on the same event; a competitor is refused.
// The server is spawned here for that relay; each dispatcher pass is
// `POST /api/test/certificate-dispatch-tick`, narrowed to the test's own event.
const { test, expect, guardFixedPortSpec } = require("./isolated-test");
const { PORT_BASE } = require("./helpers");
const { startSmtpCapture } = require("./smtp-capture");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const PORT = PORT_BASE + 107;
const BASE = `http://127.0.0.1:${PORT}`;

let smtp, child = null, childExit = null, dataDir, uploadsDir, superPass, childOut = "";

function client() {
  const jar = [];
  const call = async (method, p, data, headers = {}, signal) => {
    const r = await fetch(BASE + p, {
      method, signal,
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
    return { status: r.status, ok: r.status >= 200 && r.status < 300, body, text: t };
  };
  return {
    call,
    get: (p, h) => call("GET", p, undefined, h),
    post: (p, d, h) => call("POST", p, d, h),
    put: (p, d, h) => call("PUT", p, d, h),
    async h() { return { "x-csrf-token": (await call("GET", "/api/csrf-token")).body.csrfToken }; },
    /** The express-session id behind this client's cookie: the key `revoked_sessions` tombstones. */
    sessionId() {
      const c = jar.find(x => x.startsWith("connect.sid="));
      const v = c ? decodeURIComponent(c.slice("connect.sid=".length)) : "";
      return v.startsWith("s:") ? v.slice(2, v.lastIndexOf(".")) : v;
    },
  };
}

function sql(fn) {
  const Database = require("better-sqlite3");
  const db = new Database(path.join(dataDir, "hackathon.db"));
  try { return fn(db); } finally { db.close(); }
}

async function boot() {
  childOut = "";
  const c = spawn(process.execPath, ["server.js"], {
    cwd: path.resolve(__dirname, ".."),
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: "test",
      PORT: String(PORT), DATA_DIR: dataDir, UPLOADS_DIR: uploadsDir, BASE_URL: BASE,
      SMTP_HOST: "127.0.0.1", SMTP_PORT: String(smtp.port), SMTP_ALLOW_PLAINTEXT: "1",
      SUPERADMIN_PASSWORD_QUIET: "1", RATE_LIMIT_DISABLED: "1", LOG_CONSOLE_MIRROR: "1",
      NODE_OPTIONS: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child = c;
  c.stdout.on("data", d => { childOut += d; });
  c.stderr.on("data", d => { childOut += d; });
  // `close`, not `exit`: it comes after the child's stdout has been read to the
  // end, so its last lines (the shutdown drain's report) are in `childOut`.
  let exited = false;
  childExit = new Promise(resolve => c.once("close", (code, signal) => {
    exited = true;
    if (child === c) child = null;
    resolve({ code, signal });
  }));
  const spawnedAt = Date.now();
  const deadline = Date.now() + 40000;
  while (Date.now() < deadline && !exited) {
    try {
      const r = await fetch(`${BASE}/api/config`);
      if (r.ok) {
        const cfg = await r.json();
        if (cfg.server_started_at && new Date(cfg.server_started_at).getTime() >= spawnedAt - 2000) {
          superPass = fs.readFileSync(path.join(dataDir, ".superadmin-password"), "utf8").trim();
          return;
        }
      }
    } catch (_) {}
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error(`server never became ready. Log:\n${childOut.slice(-2000)}`);
}

/** The port must be free before a respawn binds it. */
async function portFree() {
  for (let i = 0; i < 100; i++) {
    try { await fetch(`${BASE}/healthz`); } catch (_) { return; }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`port ${PORT} was never freed`);
}

async function kill() {
  if (!child) return;
  const c = child, done = childExit;
  try { c.kill("SIGKILL"); } catch (_) { /* already gone */ }
  await done;
  await portFree();
}

test.beforeAll(async () => {
  smtp = await startSmtpCapture();
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "certbulk-"));
  uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), "certbulk-up-"));
  await boot();
});

test.afterAll(async () => {
  await kill();
  try { smtp && await smtp.close(); } catch (_) {}
  for (const d of [dataDir, uploadsDir]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} }
});

test.beforeEach(async () => {
  guardFixedPortSpec();
  // A test that stopped the server and failed before starting it again must
  // not take the next one down with it.
  if (!child) { await portFree(); await boot(); }
});
// Whatever a test did to the relay, the next one starts with a relay that delivers.
test.afterEach(() => { smtp.rejectRecipients(null); smtp.release(); });

/** The built-in superadmin, signed in. Signing in again ends the previous session (one per principal). */
async function admin() {
  const c = client();
  const r = await c.post("/api/login", { email: "superadmin", password: superPass }, await c.h());
  expect(r.ok, `superadmin login: ${r.status} ${r.text}`).toBeTruthy();
  return c;
}

let seq = 0;
const stamp = () => `${Date.now()}${++seq}`;

/** A verified, approved participant, signed up and signed in through the emailed-code doors. */
async function participant(tag) {
  const c = client();
  const s = stamp();
  const email = `${tag}-${s}@company.co`;
  await c.post("/api/test/reset-recent-code-sends", undefined, await c.h());
  await c.post("/api/auth/code/request", { email }, await c.h());
  const proof = await c.get("/api/test/last-login-code?email=" + encodeURIComponent(email));
  await c.post("/api/auth/code/redeem", { email, code: proof.body && proof.body.code }, await c.h());
  const r = await c.post("/api/register", {
    firstName: "Ledger", lastName: `Holder${tag}`, nickname: `${tag}${s}`.replace(/[^a-z0-9_]/gi, "").slice(0, 20),
    company: "Acme", title: "Eng", country: "US", timezone: "America/New_York", email,
  }, await c.h());
  expect(r.ok, `register ${tag}: ${r.status} ${r.text}`).toBeTruthy();
  const id = sql(db => db.prepare("SELECT id FROM users WHERE LOWER(email)=LOWER(?)").get(email).id);
  expect(sql(db => db.prepare("SELECT verified, approved, blocked FROM users WHERE id=?").get(id)), `PRECONDITION: ${tag} may be issued and mailed`)
    .toEqual({ verified: 1, approved: 1, blocked: 0 });
  return { c, email, id };
}

/** A live tournament of `tasks` published challenges. */
async function makeEvent(sa, { tasks = 2 } = {}) {
  const cr = await sa.post("/api/admin/competitions", {
    name: `CertLedger ${stamp()}`, event_kind: "tournament",
    start_time: new Date(Date.now() - 10 * 60_000).toISOString(), duration_minutes: 600, timezone: "UTC",
  }, await sa.h());
  expect(cr.ok, `create: ${cr.text}`).toBeTruthy();
  const comp = cr.body.competition;
  const taskIds = [];
  for (let i = 0; i < tasks; i++) {
    const tr = await sa.post("/api/admin/tasks", {
      title: `CL task ${stamp()}`, description: "<p>d</p>", difficulty: "easy",
      answer_type: "text", correct_answer: `right${i}`, status: "published",
    }, await sa.h());
    expect(tr.ok, tr.text).toBeTruthy();
    const a = await sa.post(`/api/admin/tasks/${tr.body.id}/competitions`, { competitionIds: [comp.id] }, await sa.h());
    expect(a.ok, a.text).toBeTruthy();
    taskIds.push(tr.body.id);
  }
  return { comp, taskIds };
}

async function assign(sa, compId, ps) {
  const r = await sa.post("/api/admin/competitions/assign", { userIds: ps.map(p => p.id), competitionIds: [compId] }, await sa.h());
  expect(r.ok, r.text).toBeTruthy();
  expect(r.body.assigned, `assigned ${JSON.stringify(r.body)}`).toBe(ps.length);
}

/** Enter the event and answer its first challenge (`right0` is correct). Nobody answers the second, so no all-solved end. */
async function play(p, compId, taskId, answer) {
  const sel = await p.c.post("/api/select-competition", { competitionId: compId }, await p.c.h());
  expect(sel.ok, sel.text).toBeTruthy();
  if (!taskId) return null;
  const t = await p.c.get(`/api/tasks/${taskId}`, { "x-competition-id": compId });
  expect(t.ok, t.text).toBeTruthy();
  const r = await p.c.post(`/api/tasks/${taskId}/submit`, { answer, gradingHash: t.body.grading_hash }, { ...(await p.c.h()), "x-competition-id": compId });
  expect(r.ok, `submit: ${r.text}`).toBeTruthy();
  return r.body;
}

/**
 * End the event, then one status-scheduler pass: the scheduler also runs by
 * itself, and the pass that first sees an end queues the event's job again
 * (new due time, passes reset), so it is settled before a test's own passes.
 */
async function endNow(sa, compId) {
  const r = await sa.post(`/api/admin/competitions/${compId}/end-now`, {}, await sa.h());
  expect(r.ok, `end-now: ${r.text}`).toBeTruthy();
  const s = await sa.post("/api/test/scheduler-tick", {}, await sa.h());
  expect(s.ok, `scheduler tick: ${s.text}`).toBeTruthy();
}

/** One dispatcher pass over THIS event's jobs and retries only. */
async function tickFor(sa, competitionId, force = true) {
  const r = await sa.post("/api/test/certificate-dispatch-tick", { force, competitionId }, await sa.h());
  expect(r.ok, `tick: ${r.text}`).toBeTruthy();
  return r.body;
}

/**
 * Captured congratulations emails to `email` (the sign-in code mails excluded),
 * from the `since`-th captured message on. The relay records a message when it
 * has arrived, whether or not its reply is being withheld (`hold`).
 */
function certMails(email, since = 0) {
  return smtp.messages.slice(since).filter(m => (m.rcptTo || []).some(a => a.toLowerCase() === email.toLowerCase())
    && /certificate/i.test(m.header("subject") || "") && !/sign-in code/i.test(m.header("subject") || ""));
}

/** Settles with `promise`, or fails naming `what` after `ms` with the server's last output. */
async function settled(promise, ms, what) {
  let timer;
  const t = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} (${ms} ms). Log:\n${childOut.slice(-2000)}`)), ms); });
  try { return await Promise.race([promise, t]); } finally { clearTimeout(timer); }
}

/**
 * The send park (`POST /api/test/certificate-send-delay`): every certificate
 * send waits there after its PDF render, before its re-checks, `delayMs` from
 * when it entered or until released. Called with no session: a test hook asks
 * for none.
 */
const sendPark = {
  async arm(delayMs) {
    const r = await client().post("/api/test/certificate-send-delay", { delayMs });
    expect(r.ok, `arm the send park: ${r.status} ${r.text}`).toBeTruthy();
    expect(r.body, "armed, nothing parked yet").toMatchObject({ delayMs, parked: 0 });
  },
  async state() {
    const r = await client().get("/api/test/certificate-send-delay");
    expect(r.ok, `read the send park: ${r.status} ${r.text}`).toBeTruthy();
    return r.body;
  },
  async release() {
    const r = await client().post("/api/test/certificate-send-delay", { release: true });
    expect(r.ok, `release the send park: ${r.status} ${r.text}`).toBeTruthy();
    return r.body.released;
  },
  /** Polls until `n` sends have entered the park; answers its state. */
  async entered(n) {
    let st = null;
    // Every 50 ms: the time a send stays parked is counted from its entry.
    await expect.poll(async () => (st = await this.state()).parked,
      { timeout: 15000, intervals: [50], message: `PRECONDITION: ${n} send(s) rendered and reached the park` }).toBe(n);
    return st;
  },
};

const badgeOf = (compId, userId) => sql(db => db.prepare("SELECT * FROM achievement_badges WHERE competition_id=? AND user_id=? ORDER BY created_at").all(compId, userId));
const ledgerRow = (token) => sql(db => db.prepare("SELECT * FROM certificate_emails WHERE badge_token=?").get(token));
const emailedEvents = (userId) => sql(db => db.prepare("SELECT details FROM user_events WHERE user_id=? AND event_type='certificate_emailed' ORDER BY rowid").all(userId))
  .map(r => JSON.parse(r.details));
const bulk = async (c, compId, body) => c.post(`/api/admin/competitions/${compId}/certificates/resend-bulk`, body, await c.h());
const sentEvents = (userId) => sql(db => db.prepare("SELECT details FROM user_events WHERE user_id=? AND event_type='email_sent' ORDER BY rowid").all(userId))
  .map(r => JSON.parse(r.details));
const setLedger = (token, status) => sql(db => db.prepare("UPDATE certificate_emails SET status=?, next_attempt_at=NULL WHERE badge_token=?").run(status, token).changes);

/** An ended event whose holders have each been issued a certificate; `refuse` holders' first emails failed. */
async function endedWithCertificates(sa, n, { refuse = [] } = {}) {
  const { comp, taskIds } = await makeEvent(sa);
  const ps = [];
  for (let i = 0; i < n; i++) ps.push(await participant(`b${i}`));
  await assign(sa, comp.id, ps);
  for (const p of ps) expect((await play(p, comp.id, taskIds[0], "right0")).correct).toBe(true);
  await endNow(sa, comp.id);
  const bad = new Set(refuse.map(i => ps[i].email.toLowerCase()));
  smtp.rejectRecipients(a => bad.has(String(a).toLowerCase()));
  // Due now, and an UNFORCED pass: a forced one would retry each failure at once.
  expect(sql(db => db.prepare("UPDATE certificate_dispatch_jobs SET due_at=? WHERE competition_id=?").run(new Date(Date.now() - 1000).toISOString(), comp.id).changes),
    "PRECONDITION: the end queued the event's job").toBe(1);
  const t = await tickFor(sa, comp.id, false);
  expect(t, `PRECONDITION: the pass issued and mailed: ${JSON.stringify(t)}`).toMatchObject({ issued: n, sent: n - refuse.length, failed: refuse.length });
  smtp.rejectRecipients(null);
  for (const p of ps) p.token = badgeOf(comp.id, p.id)[0].token;
  return { comp, ps };
}

/** A signed-in organiser (event admin) of `compId`. */
async function organiserOf(sa, compId) {
  const org = await participant("org");
  const g = await sa.post(`/api/admin/competitions/${compId}/admins`, { userId: org.id }, await sa.h());
  expect(g.ok, g.text).toBeTruthy();
  const oc = client();
  await oc.post("/api/test/reset-recent-code-sends", {}, await oc.h());
  await oc.post("/api/auth/code/request", { email: org.email }, await oc.h());
  const code = (await oc.get(`/api/test/last-login-code?email=${encodeURIComponent(org.email)}`)).body.code;
  expect((await oc.post("/api/auth/code/redeem", { email: org.email, code }, await oc.h())).body.ok).toBe(true);
  return { ...org, oc };
}

test.describe("bulk re-send: the two scopes, and every skip by its reason", () => {
  test("`unsent` re-sends the undelivered certificates only, skipping blocked, opted-out and in-flight holders by reason; each send recorded as one Resend", async () => {
    const sa = await admin();
    // b0 failed; b1 delivered; b2 failed then blocked; b3 failed then opted out;
    // b4 failed then in flight; b5 failed then unknown (a crash cut it).
    const { comp, ps } = await endedWithCertificates(sa, 6, { refuse: [0, 2, 3, 4, 5] });
    const [fail, done, blocked, optout, flight, unknown] = ps;
    sql(db => db.prepare("UPDATE users SET blocked=1 WHERE id=?").run(blocked.id));
    sql(db => db.prepare("INSERT INTO unsubscribed_emails (email, unsubscribed_at) VALUES (?, ?)").run(optout.email.toLowerCase(), new Date().toISOString()));
    expect(setLedger(flight.token, "sending"), "PRECONDITION: b4's send reads as in flight").toBe(1);
    expect(setLedger(unknown.token, "unknown")).toBe(1);
    expect(ledgerRow(done.token).status, "PRECONDITION: b1 was delivered").toBe("sent");
    expect(ledgerRow(fail.token).status).toBe("failed");
    const since = smtp.messages.length;

    const r = await bulk(sa, comp.id, { scope: "unsent" });
    expect(r.status, r.text).toBe(200);
    expect(r.body).toMatchObject({
      ok: true, scope: "unsent", queued: 2, sent: 2, failed: 0, deferred: 0, remaining: 0, emailsDeferred: false, limit: 200,
      // A send in flight is not "undelivered": `unsent` never takes it.
      skipped: { account_inactive: 1, opted_out: 1, in_flight: 0, no_certificate: 0, certificate_revoked: 0 },
    });
    for (const p of [fail, unknown]) {
      await expect.poll(() => certMails(p.email, since).length, { timeout: 15000, message: `${p.email} is mailed again` }).toBe(1);
      expect(ledgerRow(p.token)).toMatchObject({ status: "sent", last_error: null });
      const ev = emailedEvents(p.id).at(-1);
      expect(ev, "recorded exactly as one Resend").toMatchObject({ status: "sent", via: "resend", competition_id: comp.id });
      expect(ev.ip, "with the request context").toBeTruthy();
      expect(sentEvents(p.id).length, "and email_sent beside it").toBeGreaterThanOrEqual(2);
    }
    // NEGATIVE CONTROLS: nobody else was mailed, and their records are as they were.
    for (const p of [done, blocked, optout, flight]) expect(certMails(p.email, since), `${p.email} not mailed`).toHaveLength(0);
    expect(ledgerRow(done.token).status).toBe("sent");
    expect(ledgerRow(blocked.token).status).toBe("failed");
    expect(ledgerRow(flight.token).status, "the send in flight is left to itself").toBe("sending");
    expect(ledgerRow(optout.token).status).toBe("failed");

    // A second `unsent` pass finds nothing left to send but the skipped ones.
    const again = await bulk(sa, comp.id, { scope: "unsent" });
    expect(again.body).toMatchObject({ ok: true, queued: 0, sent: 0, skipped: { account_inactive: 1, opted_out: 1 } });
    // Named by `selected`, the send in flight is skipped as in flight, and left to itself.
    const sel = await bulk(sa, comp.id, { scope: "selected", userIds: [flight.id, blocked.id, optout.id] });
    expect(sel.body).toMatchObject({ ok: true, queued: 0, sent: 0, skipped: { in_flight: 1, account_inactive: 1, opted_out: 1 } });
    expect(ledgerRow(flight.token).status).toBe("sending");
    for (const p of [blocked, optout, flight]) expect(certMails(p.email, since), `${p.email} still not mailed`).toHaveLength(0);
  });

  test("`selected` re-sends the named holders once each; a revoked certificate and an unknown id count as no certificate; one revoked while it renders as revoked", async () => {
    const sa = await admin();
    const { comp, ps } = await endedWithCertificates(sa, 3);
    const [a, rev, c] = ps;
    sql(db => db.prepare("UPDATE achievement_badges SET revoked_at=? WHERE token=?").run(new Date().toISOString(), rev.token));
    const since = smtp.messages.length;
    const r = await bulk(sa, comp.id, { scope: "selected", userIds: [a.id, a.id, rev.id, "no-such-user"] });
    expect(r.status, r.text).toBe(200);
    expect(r.body).toMatchObject({ ok: true, scope: "selected", queued: 1, sent: 1, skipped: { no_certificate: 2 } });
    await expect.poll(() => certMails(a.email, since).length, { timeout: 15000 }).toBe(1);
    expect(certMails(rev.email, since), "the revoked certificate is not sent").toHaveLength(0);
    expect(certMails(c.email, since), "CONTROL: an unselected holder is not mailed").toHaveLength(0);
    expect(ledgerRow(a.token)).toMatchObject({ status: "sent", attempts: 2 });

    // Revoked AFTER its render, before the send: skipped as revoked, ledger put back.
    const before = ledgerRow(c.token);
    await sendPark.arm(5000);
    const pending = bulk(sa, comp.id, { scope: "selected", userIds: [c.id] });
    try {
      await sendPark.entered(1);
      sql(db => db.prepare("UPDATE achievement_badges SET revoked_at=? WHERE token=?").run(new Date().toISOString(), c.token));
    } finally { await sendPark.release(); }
    const rr = await settled(pending, 20000, "the bulk re-send answers");
    expect(rr.status, rr.text).toBe(200);
    expect(rr.body).toMatchObject({ ok: true, queued: 1, sent: 0, failed: 0, skipped: { certificate_revoked: 1 } });
    expect(certMails(c.email, since), "nothing reached the revoked holder").toHaveLength(0);
    expect(ledgerRow(c.token), "the email's record is as it was").toEqual(before);
    await sendPark.arm(0);
  });
});

test.describe("bulk re-send: refusals, the limit, the deadline", () => {
  test("bad shapes are refused; over the limit is refused; a send past the deadline is reported as still sending, and a second re-send waits for it", async () => {
    const sa = await admin();
    const { comp, ps } = await endedWithCertificates(sa, 1);
    const [p] = ps;
    for (const [body, code] of [
      [{}, "resend_scope_invalid"],
      [{ scope: "everyone" }, "resend_scope_invalid"],
      [{ scope: "selected" }, "user_ids_required"],
      [{ scope: "selected", userIds: [] }, "user_ids_required"],
      [{ scope: "selected", userIds: [7] }, "user_ids_required"],
      [{ scope: "unsent", userIds: [p.id] }, "user_ids_not_accepted"],
      [{ scope: "selected", userIds: Array.from({ length: 201 }, (_, i) => `u${i}`) }, "too_many_certificates"],
    ]) {
      const r = await bulk(sa, comp.id, body);
      expect(r.status, `${JSON.stringify(body).slice(0, 60)}: ${r.text}`).toBe(400);
      expect(r.body.code).toBe(code);
    }
    // CONTROL: exactly the limit is accepted (each unknown id counted).
    const atCap = await bulk(sa, comp.id, { scope: "selected", userIds: Array.from({ length: 200 }, (_, i) => `u${i}`) });
    expect(atCap.status, atCap.text).toBe(200);
    expect(atCap.body).toMatchObject({ queued: 0, skipped: { no_certificate: 200 } });
    expect((await bulk(sa, "no-such-event", { scope: "unsent" })).status).toBe(404);
    // Deduplicated BEFORE the limit: 201 copies of one holder are one holder, one send.
    const dup = await bulk(sa, comp.id, { scope: "selected", userIds: Array(201).fill(p.id) });
    expect(dup.status, dup.text).toBe(200);
    expect(dup.body).toMatchObject({ queued: 1, sent: 1, skipped: { no_certificate: 0 } });

    // The relay keeps the message and withholds its reply: past 10 s the answer
    // says the send is still going, and a second re-send for the event waits.
    const since = smtp.messages.length;
    smtp.hold();
    try {
      const t0 = Date.now();
      const r = await bulk(sa, comp.id, { scope: "selected", userIds: [p.id] });
      expect(r.status, r.text).toBe(200);
      expect(Date.now() - t0, "answered at the deadline").toBeGreaterThanOrEqual(9000);
      expect(r.body).toMatchObject({ ok: true, queued: 1, sent: 0, deferred: 1, emailsDeferred: true });
      const second = await bulk(sa, comp.id, { scope: "unsent" });
      expect(second.status, second.text).toBe(409);
      expect(second.body.code).toBe("certificate_resend_bulk_running");
    } finally { smtp.release(); }
    await expect.poll(() => ledgerRow(p.token).status, { timeout: 15000, message: "the held send lands once released" }).toBe("sent");
    expect(certMails(p.email, since)).toHaveLength(1);
    // Released: the event takes a re-send again.
    await expect.poll(async () => (await bulk(sa, comp.id, { scope: "selected", userIds: ["nobody"] })).status, { timeout: 5000 }).toBe(200);
  });
});

test.describe("bulk re-send: scope and the competitor lock", () => {
  test("an organiser of another event is refused and mails nobody (superadmin control); in scope it sends; a competitor is refused", async () => {
    const sa = await admin();
    const mine = await endedWithCertificates(sa, 1, { refuse: [0] });
    const other = await endedWithCertificates(sa, 1, { refuse: [0] });
    const org = await organiserOf(sa, mine.comp.id);
    const since = smtp.messages.length;

    const out = await bulk(org.oc, other.comp.id, { scope: "unsent" });
    expect(out.status, out.text).toBe(403);
    expect(out.body.code).toBe("event_admin_out_of_scope");
    const outSel = await bulk(org.oc, other.comp.id, { scope: "selected", userIds: [other.ps[0].id] });
    expect(outSel.status).toBe(403);
    expect(certMails(other.ps[0].email, since), "nothing reached the other event's holder").toHaveLength(0);
    expect(ledgerRow(other.ps[0].token).status).toBe("failed");

    const own = await bulk(org.oc, mine.comp.id, { scope: "unsent" });
    expect(own.status, own.text).toBe(200);
    expect(own.body).toMatchObject({ ok: true, sent: 1 });
    await expect.poll(() => certMails(mine.ps[0].email, since).length, { timeout: 15000 }).toBe(1);
    const ev = sql(db => db.prepare("SELECT changed_by FROM user_events WHERE user_id=? AND event_type='certificate_emailed' ORDER BY rowid DESC LIMIT 1").get(mine.ps[0].id));
    expect(ev.changed_by.toLowerCase(), "the organiser is the actor").toBe(org.email.toLowerCase());

    // CONTROL: the superadmin reaches the other event.
    const ctl = await bulk(sa, other.comp.id, { scope: "unsent" });
    expect(ctl.body).toMatchObject({ ok: true, sent: 1 });
    await expect.poll(() => certMails(other.ps[0].email, since).length, { timeout: 15000 }).toBe(1);

    // The competitor lock: the organiser competing in their event is refused.
    sql(db => {
      db.prepare("UPDATE competitions SET staff_compete=1 WHERE id=?").run(mine.comp.id);
      db.prepare("INSERT INTO competition_users (competition_id, user_id, assigned_at) VALUES (?, ?, ?)").run(mine.comp.id, org.id, new Date().toISOString());
    });
    setLedger(mine.ps[0].token, "failed");
    const n0 = certMails(mine.ps[0].email, since).length;
    const lock = await bulk(org.oc, mine.comp.id, { scope: "unsent" });
    expect(lock.status, lock.text).toBe(403);
    expect(lock.body.code).toBe("competitor_cannot_edit");
    expect(certMails(mine.ps[0].email, since), "the competitor sent nothing").toHaveLength(n0);
  });
});


test.describe("bulk re-send: the admin is re-asked after the render", () => {
  test("an organiser blocked while the PDFs render sends nothing, is refused, and the email records are put back", async () => {
    const sa = await admin();
    const { comp, ps } = await endedWithCertificates(sa, 2, { refuse: [0, 1] });
    const org = await organiserOf(sa, comp.id);
    const before = ps.map(p => ledgerRow(p.token));
    const since = smtp.messages.length;
    await sendPark.arm(5000);
    const pending = bulk(org.oc, comp.id, { scope: "unsent" });
    try {
      await sendPark.entered(2);
      sql(db => db.prepare("UPDATE users SET blocked=1 WHERE id=?").run(org.id));
    } finally { await sendPark.release(); }
    const r = await settled(pending, 20000, "the bulk re-send answers");
    expect(r.status, r.text).toBe(403);
    expect(r.body).toMatchObject({ code: "admin_access_revoked", sent: 0 });
    for (const p of ps) expect(certMails(p.email, since), `${p.email} not mailed`).toHaveLength(0);
    expect(ps.map(p => ledgerRow(p.token)), "each record as it was").toEqual(before);
    await sendPark.arm(0);
    // CONTROL: the superadmin's re-send of the same certificates goes.
    const ctl = await bulk(sa, comp.id, { scope: "unsent" });
    expect(ctl.body).toMatchObject({ ok: true, sent: 2 });
  });
});
