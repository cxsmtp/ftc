// @ts-check
//
// CONNECTION SAFETY FOR THE MAIL SERVER (v9.9.0; lib/connection-guard.js),
// driven against REAL relays (tests/smtp-capture.js) on a server of its own.
//
// Held here:
//   • a check of the relay in force that passes remembers it as the last known
//     good one (the environment's relay, then a relay saved in Settings);
//   • a saved relay that fails its check AS A CHANGE (Settings' check after a
//     save) is replaced by the last good one: the environment's (the saved row
//     goes) or a saved one (its row comes back, password still encrypted and
//     still working); the next mail goes through it;
//   • the rollback is recorded (`smtp` `rolled_back` by system, naming hosts and
//     ports, never a username or password, with the request's IP) and every
//     admin gets the notice with the "How to fix it" box once;
//   • a PLAIN check of a failing relay never rolls back, and reports the box
//     (in Settings' read and the connections read);
//   • the password is never written in the clear anywhere under DATA_DIR.
const { test, expect, guardFixedPortSpec, _waitPortFree } = require("./isolated-test");
const { PORT_BASE } = require("./helpers");
const { startSmtpCapture } = require("./smtp-capture");
const { readySpawnedServer } = require("./spawned-server");
const fs = require("fs");
const os = require("os");
const net = require("net");
const path = require("path");
const { spawn } = require("child_process");

const PORT = PORT_BASE + 178;
const BASE = `http://127.0.0.1:${PORT}`;
const APP_USER = "guard-relay-user";
const APP_PASS = "Guard-Relay-Secret-5r8T";

test.beforeEach(() => guardFixedPortSpec());

function client() {
  const jar = [];
  const call = async (method, p, data, headers = {}) => {
    const r = await fetch(BASE + p, {
      method,
      headers: { "content-type": "application/json", ...(jar.length ? { cookie: jar.join("; ") } : {}), ...headers },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    for (const c of (r.headers.getSetCookie ? r.headers.getSetCookie() : [])) {
      const kv = c.split(";")[0], k = kv.split("=")[0];
      const i = jar.findIndex(x => x.startsWith(k + "="));
      if (i >= 0) jar[i] = kv; else jar.push(kv);
    }
    const t = await r.text();
    let body = t;
    try { body = JSON.parse(t); } catch (e) { body = t; }
    return { status: r.status, body, text: t };
  };
  let csrf = null;
  return {
    async refreshCsrf() { csrf = (await call("GET", "/api/csrf-token")).body.csrfToken; },
    get: (p) => call("GET", p),
    send: (m, p, d) => call(m, p, d, { "x-csrf-token": csrf }),
  };
}

async function boot(dataDir, envOverrides) {
  const out = { text: "" };
  const spawnedAt = Date.now();
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: "test",
    PORT: String(PORT), DATA_DIR: dataDir, UPLOADS_DIR: path.join(dataDir, "uploads"), BASE_URL: BASE,
    SMTP_ALLOW_PLAINTEXT: "1", SUPERADMIN_PASSWORD_QUIET: "1", RATE_LIMIT_DISABLED: "1", HSTS: "0",
    LOG_CONSOLE_MIRROR: "0", NODE_OPTIONS: "",
    ...envOverrides,
  };
  const child = spawn(process.execPath, [path.resolve(__dirname, "..", "server.js")], { env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", d => { out.text += d; });
  child.stderr.on("data", d => { out.text += d; });
  const closed = new Promise(r => child.once("close", r));
  const password = await readySpawnedServer({ base: BASE, child, dataDir, spawnedAt, output: () => out.text });
  const c = client();
  await c.refreshCsrf();
  const li = await c.send("POST", "/api/login", { username: "superadmin", password });
  expect(li.status, `superadmin sign-in: ${li.text}`).toBe(200);
  await c.refreshCsrf();
  return { child, out, c, async stop() { if (child.exitCode === null) child.kill("SIGKILL"); await closed; await _waitPortFree(PORT); } };
}

/** A port nothing listens on (bound, then closed). */
async function deadPort() {
  const s = net.createServer();
  await new Promise(r => s.listen(0, "127.0.0.1", r));
  const port = /** @type {any} */ (s.address()).port;
  await new Promise(r => s.close(r));
  return port;
}

async function mailProof(tag) {
  const c = client();
  await c.refreshCsrf();
  const email = `${tag}-${Date.now().toString(36)}@company.co`;
  const r = await c.send("POST", "/api/auth/code/request", { email });
  expect(r.status, `code request ${tag}: ${r.text}`).toBe(200);
  return email;
}

function filesHolding(dir, needle) {
  const hits = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (fs.readFileSync(p).includes(Buffer.from(needle, "utf8"))) hits.push(path.relative(dir, p));
    }
  };
  walk(dir);
  return hits;
}

test("a saved mail server that fails its check as a change is replaced by the last one that passed", async () => {
  test.setTimeout(150_000);
  const envRelay = await startSmtpCapture({ auth: false });
  const appRelay = await startSmtpCapture({ auth: true });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "conn-guard-"));
  let srv = null;
  try {
    srv = await boot(dataDir, { SMTP_HOST: "127.0.0.1", SMTP_PORT: String(envRelay.port), SMTP_USER: "", SMTP_PASS: "", EMAIL_FROM: "env@acme.test" });
    const { c } = srv;
    const check = (afterChange) => c.send("POST", "/api/admin/connections/check", afterChange ? { topic: "email", after_change: true } : { topic: "email" });
    const save = async (values) => {
      const v = (await c.get("/api/admin/smtp-settings")).body.version;
      const r = await c.send("PUT", "/api/admin/smtp-settings", { ...values, expectedVersion: v });
      expect(r.status, r.text).toBe(200);
    };

    // 1. The environment's relay passes: remembered as the last good one.
    const ok0 = await check(false);
    expect(ok0.status, ok0.text).toBe(200);
    expect(ok0.body.state).toBe("ok");

    // 2. A saved relay on a dead port fails as a change: back to the environment's.
    const dead1 = await deadPort();
    await save({ host: "127.0.0.1", port: dead1, security: "starttls", username: "", sender: "dead@acme.test" });
    const rb1 = await check(true);
    expect(rb1.status, rb1.text).toBe(200);
    expect(rb1.body.rolled_back, rb1.text).toBe(true);
    expect(rb1.body.failed_fix.code).toBe("refused");
    expect(rb1.body.failed_fix.facts).toContainEqual({ label: "Port", value: String(dead1) });
    expect(rb1.body.state, "the relay that came back was checked at once").toBe("ok");
    const g1 = (await c.get("/api/admin/smtp-settings")).body;
    expect(g1.saved, "the failing saved relay is gone").toBeNull();
    expect(g1.in_use.source).toBe("environment");
    const a = await mailProof("after-rollback");
    await envRelay.waitFor(m => m.rcptTo.includes(a));

    // The notice and the record.
    const al = (await c.get("/api/admin/alerts")).body;
    const n1 = al.connection_notices.find(n => n.topic === "email");
    expect(n1, JSON.stringify(al.connection_notices)).toBeTruthy();
    expect(n1.from).toEqual({ source: "app", host: "127.0.0.1", port: dead1, security: "starttls", sender: "dead@acme.test" });
    expect(n1.to.source).toBe("environment");
    expect(n1.fix.code).toBe("refused");
    const ev = (await c.get("/api/admin/settings/events?limit=50")).body;
    const rows = Array.isArray(ev) ? ev : (ev.events || ev.rows || []);
    const rec = rows.find(r => r.setting_key === "smtp" && r.event_type === "rolled_back");
    expect(rec, "a rolled_back settings event").toBeTruthy();
    expect(rec.changed_by).toBe("system");
    const det = typeof rec.details === "string" ? JSON.parse(rec.details) : rec.details;
    expect(det.reason).toBe("check_after_save");
    expect(det.ip, "the request's context rides the record").toBeTruthy();
    expect((await c.send("POST", `/api/admin/connection-notices/${n1.id}/seen`)).status).toBe(200);

    // 3. A working saved relay passes as a change: kept, and now the last good one.
    await save({ host: "127.0.0.1", port: appRelay.port, security: "starttls", username: APP_USER, password: APP_PASS, sender: "app@acme.test" });
    const ok3 = await check(true);
    expect(ok3.body.state, ok3.text).toBe("ok");
    expect(ok3.body.rolled_back).toBeUndefined();
    expect((await c.get("/api/admin/smtp-settings")).body.in_use.source).toBe("app");

    // 4. Another dead relay fails as a change: the SAVED good relay comes back, password and all.
    const dead2 = await deadPort();
    await save({ host: "127.0.0.1", port: dead2, security: "starttls", username: "", sender: "dead2@acme.test" });
    const rb4 = await check(true);
    expect(rb4.body.rolled_back, rb4.text).toBe(true);
    const g4 = (await c.get("/api/admin/smtp-settings")).body;
    expect(g4.saved.port).toBe(appRelay.port);
    expect(g4.saved.password_set).toBe(true);
    const b = await mailProof("back-to-app");
    await appRelay.waitFor(m => m.rcptTo.includes(b));
    expect(appRelay.logins, "the restored relay signs in with its password").toContainEqual({ user: APP_USER, pass: APP_PASS });

    // 5. A PLAIN check of a failing relay never rolls back, and says how to fix it.
    const dead3 = await deadPort();
    await save({ host: "127.0.0.1", port: dead3, security: "starttls", username: "", sender: "dead3@acme.test" });
    const plain = await check(false);
    expect(plain.body.state).toBe("failing");
    expect(plain.body.rolled_back).toBeUndefined();
    expect(plain.body.fix.code).toBe("refused");
    const g5 = (await c.get("/api/admin/smtp-settings")).body;
    expect(g5.saved.port, "still the failing relay").toBe(dead3);
    expect(g5.health.state).toBe(false);
    expect(g5.health.fix.code).toBe("refused");
    expect((await c.get("/api/admin/connections")).body.email.fix.code).toBe("refused");

    // Nothing under DATA_DIR holds the password in the clear (the last good copy included).
    expect(filesHolding(dataDir, APP_PASS)).toEqual([]);
  } finally {
    if (srv) await srv.stop();
    await envRelay.close();
    await appRelay.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
