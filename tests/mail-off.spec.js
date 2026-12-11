// @ts-check
//
// THE APP STARTS WITHOUT A MAIL SERVER (owner decision, 10 Dec 2026).
//
// No SMTP_HOST in the environment and none saved in Settings → Email (SMTP):
// boot used to stop FATAL, which left a fresh install unable to reach the one
// page that sets a relay. Now MAIL IS OFF (lib/email.js `mailConfigured`):
//   • the server becomes ready (/readyz 200: a strict health check must not
//     restart-loop it) and the built-in superadmin signs in by password;
//   • the anonymous code door answers the same `{ok:true, mail_off:true}` for
//     every input and mints nothing (no code or proof nobody can receive);
//   • a send records not-sent (`email_sent`, `error: "mail_off"`) and reports
//     it (an invitation is undelivered, the test email 502 `mail_off`);
//   • the background mail passes HOLD (`held:true, mail_off:true`), spending no
//     attempt; the admin's own Resend and Send now are refused `mail_off`;
//   • the alerts read carries `mail_configured:false`, which the admin shell
//     shows as a banner with a door to Settings → Email (SMTP);
//   • saving a relay there turns mail on at once, no restart: the next code
//     request is mailed, the passes run, the banner goes.
// Each test spawns its own server.js with no SMTP_* at all, beside a capturing
// relay (tests/smtp-capture.js) saved later through the real route.
const { test, expect, guardFixedPortSpec, _waitPortFree } = require("./isolated-test");
const { PORT_BASE } = require("./helpers");
const { startSmtpCapture } = require("./smtp-capture");
const { readySpawnedServer } = require("./spawned-server");
const { AxeBuilder, AXE_GATED_IMPACTS } = require("./ui-admin-helpers");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const PORT = PORT_BASE + 177;
const BASE = `http://127.0.0.1:${PORT}`;
const SENDER = "no-reply@mailoff.test";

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

/** Spawn server.js with NO mail relay anywhere; resolves once it answers, with its superadmin password. */
async function boot(dataDir) {
  const out = { text: "" };
  const spawnedAt = Date.now();
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: "test",
    PORT: String(PORT), DATA_DIR: dataDir, UPLOADS_DIR: path.join(dataDir, "uploads"), BASE_URL: BASE,
    SMTP_ALLOW_PLAINTEXT: "1", SUPERADMIN_PASSWORD_QUIET: "1", RATE_LIMIT_DISABLED: "1", HSTS: "0",
    LOG_CONSOLE_MIRROR: "1", NODE_OPTIONS: "",
    // Deliberately no SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS or EMAIL_FROM.
  };
  const child = spawn(process.execPath, [path.resolve(__dirname, "..", "server.js")], { env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", d => { out.text += d; });
  child.stderr.on("data", d => { out.text += d; });
  const closed = new Promise(r => child.once("close", r));
  const password = await readySpawnedServer({ base: BASE, child, dataDir, spawnedAt, output: () => out.text });
  return { child, out, password, async stop() { if (child.exitCode === null) child.kill("SIGKILL"); await closed; await _waitPortFree(PORT); } };
}

async function superadmin(password) {
  const c = client();
  await c.refreshCsrf();
  const li = await c.send("POST", "/api/login", { username: "superadmin", password });
  expect(li.status, `the built-in superadmin signs in by password with mail off: ${li.text}`).toBe(200);
  await c.refreshCsrf();
  return c;
}

function emailSentRows(dataDir) {
  const Database = require("better-sqlite3");
  const d = new Database(path.join(dataDir, "hackathon.db"), { readonly: true, fileMustExist: true });
  try {
    return d.prepare("SELECT details FROM orphan_events WHERE event_type='email_sent'").all().map(r => JSON.parse(r.details));
  } finally { d.close(); }
}

const tmpDataDir = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `mailoff-${tag}-`));

test("no relay: the server is ready, every send fails truthfully, the mail passes hold; a saved relay turns mail on with no restart", async () => {
  test.setTimeout(150_000);
  const relay = await startSmtpCapture();
  const dataDir = tmpDataDir("api");
  let srv = null;
  try {
    srv = await boot(dataDir);
    expect(srv.out.text, "it says mail is off, and does not stop").toMatch(/email is OFF and nothing will be sent/);
    expect(srv.out.text).not.toMatch(/FATAL/);
    const ready = await fetch(`${BASE}/readyz`);
    expect(ready.status, "a mail-less install is ready").toBe(200);
    expect((await ready.json()).ready).toBe(true);

    const c = await superadmin(srv.password);

    // The anonymous code door: one answer for every input, nothing minted.
    const anon = client();
    await anon.refreshCsrf();
    const work = `walkup-${Date.now().toString(36)}@company.co`;
    const answers = [];
    for (const email of [work, "superadmin", "not-an-address", `other-${Date.now().toString(36)}@acme.co`]) {
      const r = await anon.send("POST", "/api/auth/code/request", { email });
      expect(r.status, r.text).toBe(200);
      answers.push(r.text);
    }
    expect(new Set(answers).size, `byte-identical for every input: ${answers.join(" | ")}`).toBe(1);
    expect(JSON.parse(answers[0])).toEqual({ ok: true, mail_off: true });
    const minted = await anon.get(`/api/test/last-login-code?email=${encodeURIComponent(work)}`);
    expect(minted.body && minted.body.code, `no proof was minted for ${work}: ${minted.text}`).toBeFalsy();

    // A send records not-sent, and the request reports it.
    const invitee = `invitee-${Date.now().toString(36)}@company.co`;
    const inv = await c.send("POST", "/api/admin/invitations", { emails: [invitee] });
    expect(inv.status, inv.text).toBe(200);
    expect(inv.body.undeliveredInvites.map(u => u.email), "the invitation is reported undelivered").toContain(invitee);
    expect(inv.body.emailsSent).toBe(0);
    await expect.poll(() => emailSentRows(dataDir).filter(d => d.to === invitee).map(d => ({ success: d.success, error: d.error })))
      .toEqual([{ success: false, error: "mail_off" }]);

    const te = await c.send("POST", "/api/admin/test-email", { to: "ops@company.co" });
    expect(te.status, te.text).toBe(502);
    expect(te.body.code).toBe("mail_off");

    // The background passes hold, spending nothing.
    for (const hook of ["certificate-dispatch-tick", "team-report-tick", "reminder-tick"]) {
      const t = await c.send("POST", `/api/test/${hook}`, { force: true });
      expect(t.status, t.text).toBe(200);
      expect(t.body.held, `${hook} holds with mail off`).toBe(true);
      expect(t.body.mail_off, `${hook} says why`).toBe(true);
    }

    // What the admin shell and the Settings card read.
    const al = await c.get("/api/admin/alerts");
    expect(al.body.mail_configured, al.text).toBe(false);
    const sh = await c.get("/api/admin/system-health");
    expect(sh.body.mail_configured, `About & health says mail is off: ${sh.text}`).toBe(false);
    const g = await c.get("/api/admin/smtp-settings");
    expect(g.body.mail_configured).toBe(false);
    expect(g.body.in_use).toBeNull();
    expect(relay.messages.length, "nothing reached any relay").toBe(0);

    // Save a relay: mail is on at once.
    const s = await c.send("PUT", "/api/admin/smtp-settings", { host: "127.0.0.1", port: relay.port, security: "starttls", username: "", sender: SENDER, expectedVersion: null });
    expect(s.status, s.text).toBe(200);
    expect(s.body.mail_configured).toBe(true);
    expect((await c.get("/api/admin/alerts")).body.mail_configured, "the banner's state follows at once").toBe(true);
    const after = `after-${Date.now().toString(36)}@company.co`;
    const r2 = await anon.send("POST", "/api/auth/code/request", { email: after });
    expect(r2.body, "CONTROL: with a relay the answer is the ordinary one").toEqual({ ok: true });
    await relay.waitFor(m => m.rcptTo.includes(after));
    const t2 = await c.send("POST", "/api/test/certificate-dispatch-tick", { force: true });
    expect(t2.body.held, `CONTROL: the pass runs once mail is on: ${t2.text}`).toBeUndefined();
  } finally {
    if (srv) await srv.stop();
    await relay.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("no relay: the superadmin sees the mail-off banner and its door; the sign-in card says no code was sent; a save clears the banner live", async ({ browser }) => {
  test.setTimeout(150_000);
  const relay = await startSmtpCapture();
  const dataDir = tmpDataDir("ui");
  let srv = null;
  const ctx = await browser.newContext({ baseURL: BASE });
  const anonCtx = await browser.newContext({ baseURL: BASE });
  try {
    srv = await boot(dataDir);
    // The sign-in card, signed out: Continue says no code can be sent, and opens no code step.
    const anon = await anonCtx.newPage();
    await anon.goto("/");
    await anon.waitForFunction(() => document.documentElement.dataset.booted === "1");
    await anon.fill("#login-email", `walkup-${Date.now().toString(36)}@company.co`);
    await anon.locator("#login-email").press("Enter");
    await expect(anon.locator("#login-error")).toBeVisible();
    await expect(anon.locator("#login-error")).toContainText("no sign-in code was sent");
    await expect(anon.locator("#signin-code-overlay"), "no code step for a code that was never sent").toHaveCount(0);

    // The superadmin's panel: the banner and its door.
    const tok = (await (await ctx.request.get("/api/csrf-token")).json()).csrfToken;
    const li = await ctx.request.post("/api/login", { data: { username: "superadmin", password: srv.password }, headers: { "x-csrf-token": tok } });
    expect(li.status(), await li.text()).toBe(200);
    const page = await ctx.newPage();
    await page.goto("/");
    const banner = page.locator("#smtp-banner");
    await expect(banner).toBeVisible({ timeout: 20_000 });
    await expect(banner).toContainText("Email is off: no mail server is set.");
    const door = banner.getByRole("button", { name: "Set up email" });
    await expect(door).toBeVisible();
    // AA by day and by night (the house look follows the device's mode).
    for (const colorScheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme });
      const axe = await new AxeBuilder({ page }).include("#smtp-banner").analyze();
      expect(axe.passes.length, `anti-vacuity: axe checked the banner (${colorScheme})`).toBeGreaterThan(0);
      const bad = axe.violations.filter((v) => AXE_GATED_IMPACTS.has(v.impact));
      expect(bad.map(v => `${v.id}: ${v.nodes.map(n => n.target.join(" ")).join(", ")}`), `axe on the banner (${colorScheme})`).toEqual([]);
    }
    await door.click();
    await expect(page.locator("#smtp-mail-off"), "the door opens Settings → Email (SMTP), which says mail is off").toBeVisible();
    await expect(page.locator("#smtp-mail-off")).toContainText("nothing is being sent");

    // Save a relay through the card: the banner goes at once, no restart.
    await page.locator("#smtp-change > summary").click();
    await page.fill("#smtp-host", "127.0.0.1");
    await page.fill("#smtp-port", String(relay.port));
    await page.fill("#smtp-username", "");
    await page.fill("#smtp-sender", SENDER);
    await page.locator('[data-action="smtp-save"]').click();
    await page.locator("#modal-overlay").getByRole("button", { name: "Save" }).click();
    await expect(banner, "the banner leaves once a relay is saved").toBeHidden();
    await expect(page.locator("#smtp-mail-off")).toHaveCount(0);
  } finally {
    await ctx.close();
    await anonCtx.close();
    if (srv) await srv.stop();
    await relay.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
