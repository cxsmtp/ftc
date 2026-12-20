// @ts-check
//
// CONNECTION SAFETY (v9.9.0): lib/connection-guard.js, lib/troubleshoot.js,
// routes/connections.js, on the shared test server. The mail server's rollback
// against real relays is tests/connection-safety-relays.spec.js.
//
// Held here:
//   • "How to fix it": every failure class of the mail server and of a
//     Checkmarx One key is told apart, the most likely fix first, and no
//     username, password or key ever reaches the box;
//   • the default Checkmarx One key: a check that passes remembers it; a new key
//     failing its check AS A CHANGE is replaced by the last key that passed
//     (recorded `rolled_back` by system with the request's context, a one-time
//     notice per admin); a plain check never rolls back; Checkmarx One's own
//     outage (5xx, 429) never rolls back;
//   • the notice: once per admin, dismissed for that admin only, refused for an
//     unknown id;
//   • the watchdog's Checkmarx One check: skipped until a key is set, its own
//     words when the key fails;
//   • who may: a reader of Settings checks; only a holder of the connection's
//     own permission checks "as a change"; the alerts read sends the "How to fix
//     it" box and what was replaced only to a reader of Settings; an event
//     admin reads none of it.
const { test, expect } = require("./isolated-test");
const { apiLogin } = require("./helpers");
const { H, makeParticipant } = require("./event-admin-helpers");

const T = Date.now().toString(36);

/** A Checkmarx One API key that decodes (lib/cxone.js decodeCxOneApiKey) for `tenant`; never valid upstream. */
function fakeKey(tenant) {
  const b = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b({ alg: "HS256", typ: "JWT" })}.${b({ iss: `https://deu.iam.checkmarx.net/auth/realms/${tenant}`, sub: "x" })}.c2ln`;
}

test.describe("How to fix it", () => {
  test("the mail server's failures are told apart, and no credential reaches the box", () => {
    const { explainSmtpError } = require("../lib/troubleshoot");
    const cfg = { host: "smtp.acme.test", port: 587, security: "starttls", username: "relay-user-secret", sender: "no-reply@acme.test" };
    const cases = [
      [{ code: "EDNS", message: "getaddrinfo ENOTFOUND smtp.acme.test" }, "dns"],
      [{ code: "ESOCKET", message: "connect ECONNREFUSED 127.0.0.1:587" }, "refused"],
      [{ code: "ETIMEDOUT", message: "Connection timeout" }, "timeout"],
      [{ code: "ETLS", message: "Server does not support STARTTLS" }, "tls_required"],
      [{ code: "ESOCKET", message: "1408F10B:SSL routines:ssl3_get_record:wrong version number" }, "tls_mismatch"],
      [{ code: "ESOCKET", message: "self signed certificate in certificate chain" }, "tls_certificate"],
      [{ code: "EAUTH", responseCode: 535, command: "AUTH PLAIN", message: "Invalid login: 535 5.7.3 Authentication unsuccessful" }, "auth"],
      [{ code: "EENVELOPE", responseCode: 553, command: "MAIL FROM", message: "553 sender not allowed" }, "sender_refused"],
      [{ code: "EMESSAGE", message: "something else" }, "unknown"],
    ];
    const seen = new Set();
    for (const [err, want] of cases) {
      const fix = explainSmtpError(err, cfg);
      expect(fix.code, `${err.message} → ${want}`).toBe(want);
      expect(fix.topic).toBe("email");
      expect(fix.problem.length).toBeGreaterThan(10);
      expect(fix.steps.length).toBeGreaterThan(0);
      seen.add(fix.problem);
      const text = JSON.stringify(fix);
      expect(text, "the username is never in the box").not.toContain("relay-user-secret");
      expect(fix.facts).toContainEqual({ label: "Username", value: "set" });
      expect(fix.facts).toContainEqual({ label: "Server", value: "smtp.acme.test" });
    }
    expect(seen.size, "each class has its own sentence").toBe(cases.length);
    // Port 465 asks for implicit TLS in its step.
    expect(explainSmtpError({ message: "wrong version number" }, { ...cfg, port: 465 }).steps[0]).toContain("TLS (implicit)");
  });

  test("a Checkmarx One key's failures are told apart, and the key never reaches the box", () => {
    const { explainCxOneError } = require("../lib/troubleshoot");
    const cfg = { iamUrl: "https://deu.iam.checkmarx.net", tenant: "acme", apiKey: "SECRET-KEY-VALUE" };
    const cases = [
      [{ invalid: true }, "invalid_key"], [{ status: 400 }, "key_refused"], [{ status: 401 }, "key_refused"],
      [{ status: 403 }, "forbidden"], [{ status: 404 }, "tenant_not_found"], [{ status: 503 }, "service_busy"],
      [{ status: 429 }, "service_busy"], [{ error: "ENOTFOUND" }, "dns"], [{ error: "TimeoutError" }, "unreachable"],
      [{ error: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" }, "tls_certificate"], [{}, "unknown"],
    ];
    for (const [r, want] of cases) {
      const fix = explainCxOneError(r, cfg);
      expect(fix.code, `${JSON.stringify(r)} → ${want}`).toBe(want);
      expect(JSON.stringify(fix)).not.toContain("SECRET-KEY-VALUE");
    }
    expect(explainCxOneError({ status: 401 }, cfg).facts).toEqual([
      { label: "Sign-in server", value: "deu.iam.checkmarx.net" }, { label: "Tenant", value: "acme" }, { label: "Answer", value: "HTTP 401" }]);
  });
});

test.describe("the default Checkmarx One key", () => {
  test("a new key that fails as a change is replaced by the last one that passed, and every admin is told once", async () => {
    const { api: sa, csrf } = await apiLogin("superadmin");
    const hook = (body) => sa.post("/api/test/connection-check", { headers: H(csrf), data: { topic: "cxone", ...body } });
    const saveKey = (k) => sa.put("/api/admin/default-cxone", { headers: H(csrf), data: { cxone_api_key: k, cxone_group_name: "" } });
    try {
      // Nothing set: nothing to check.
      expect((await (await hook({ reset: true, simulate: { status: 200 } })).json()).state).toBe("not_set");

      // A key that passes is remembered.
      expect((await saveKey(fakeKey(`good${T}`))).status()).toBe(200);
      const first = await (await hook({ simulate: { status: 200 } })).json();
      expect(first.state).toBe("ok");
      expect(first.fix, "nothing to fix").toBeUndefined();

      // A PLAIN check of a failing key never rolls back (negative control).
      expect((await saveKey(fakeKey(`plain${T}`))).status()).toBe(200);
      const plain = await (await hook({ simulate: { status: 401 } })).json();
      expect(plain.state).toBe("failing");
      expect(plain.rolled_back).toBeUndefined();
      expect((await (await sa.get("/api/admin/default-cxone")).json()).cxone_tenant, "still the failing key").toBe(`plain${T}`);

      // Checkmarx One's own outage never rolls back.
      const busy = await (await hook({ afterChange: true, simulate: { status: 503 } })).json();
      expect(busy.state).toBe("failing");
      expect(busy.fix.code).toBe("service_busy");
      expect(busy.rolled_back).toBeUndefined();
      expect((await (await sa.get("/api/admin/default-cxone")).json()).cxone_tenant).toBe(`plain${T}`);

      // An admin who lost the right during the check (the route's re-asked
      // adminAuthzDenied) rolls nothing back.
      const denied = await (await hook({ afterChange: true, recheckDenies: true, simulate: { status: 401 } })).json();
      expect(denied.state).toBe("failing");
      expect(denied.rolled_back, "the recheck refused: no rollback").toBeUndefined();
      expect((await (await sa.get("/api/admin/default-cxone")).json()).cxone_tenant).toBe(`plain${T}`);

      // A key refused as a change: the last good key comes back.
      const failed = await (await hook({ afterChange: true, simulate: { status: 401 } })).json();
      expect(failed.rolled_back).toBe(true);
      expect(failed.fix.code).toBe("key_refused");
      expect((await (await sa.get("/api/admin/default-cxone")).json()).cxone_tenant, "the last good key is back").toBe(`good${T}`);
      const conns = await (await sa.get("/api/admin/connections")).json();
      expect(conns.cxone.state, "the key that came back is not checked yet").toBe("unknown");

      // Recorded by system, naming tenants only, with the request's context (the hook carries none, so read the type).
      const ev = await (await sa.get("/api/admin/settings/events?limit=50")).json();
      const rows = Array.isArray(ev) ? ev : (ev.events || ev.rows || []);
      const rb = rows.find(r => r.setting_key === "default_cxone" && r.event_type === "rolled_back");
      expect(rb, "a rolled_back settings event").toBeTruthy();
      expect(rb.changed_by).toBe("system");
      const det = typeof rb.details === "string" ? JSON.parse(rb.details) : rb.details;
      expect(det.from).toEqual({ tenant: `plain${T}` });
      expect(det.to).toEqual({ tenant: `good${T}` });
      expect(JSON.stringify(rb), "no key in the record").not.toContain(fakeKey(`good${T}`).split(".")[1]);

      // The notice: on the alerts read, once, for this admin.
      const a1 = await (await sa.get("/api/admin/alerts")).json();
      const notice = (a1.connection_notices || []).find(n => n.topic === "cxone" && n.from && n.from.tenant === `plain${T}`);
      expect(notice, "the rollback notice").toBeTruthy();
      expect(notice.fix.code).toBe("key_refused");
      expect(notice.seen_by, "who saw it is not sent").toBeUndefined();
      expect((await sa.post(`/api/admin/connection-notices/${notice.id}/seen`, { headers: H(csrf) })).status()).toBe(200);
      const a2 = await (await sa.get("/api/admin/alerts")).json();
      expect((a2.connection_notices || []).some(n => n.id === notice.id), "dismissed for this admin").toBe(false);
      expect((await sa.post("/api/admin/connection-notices/0123456789abcdef/seen", { headers: H(csrf) })).status()).toBe(404);
      expect((await sa.post("/api/admin/connection-notices/not-an-id/seen", { headers: H(csrf) })).status()).toBe(404);
    } finally {
      await sa.delete("/api/admin/default-cxone", { headers: H(csrf) });
      await sa.dispose();
    }
  });

  test("the settings export never carries the last good key", async () => {
    const { api: sa, csrf } = await apiLogin("superadmin");
    try {
      const key = fakeKey(`exp${T}`);
      await sa.put("/api/admin/default-cxone", { headers: H(csrf), data: { cxone_api_key: key, cxone_group_name: "" } });
      await sa.post("/api/test/connection-check", { headers: H(csrf), data: { topic: "cxone", simulate: { status: 200 } } });
      const r = await sa.get("/api/admin/export/settings");
      expect(r.status(), await r.text()).toBe(200);
      const body = await r.text();
      const json = JSON.parse(body);
      expect(json.settings.default_cxone_last_good_key, "the row is there, redacted (a positive control)").toBe("[REDACTED]");
      expect(body, "neither the key nor its last good copy").not.toContain(key.split(".")[1]);
    } finally {
      await sa.delete("/api/admin/default-cxone", { headers: H(csrf) });
      await sa.dispose();
    }
  });
});

test.describe("the watchdog's Checkmarx One check", () => {
  test("skips until a key is set, fails with its own words when the key does not sign in, passes when it does", async () => {
    const W = require("../lib/watchdog");
    expect(W.CHECKS, "a check of its own, after mail").toEqual(["database", "mail", "cxone", "disk", "queues", "errors"]);
    const run = async (state) => W.buildChecks({ checkCxOne: async () => ({ state }) }).cxone();
    expect(await run("not_set")).toEqual({ skip: "not_set" });
    expect(await run("failing")).toEqual({ ok: false, code: "cxone_failed" });
    expect(await run("ok")).toEqual({ ok: true });
    expect(await run("unknown"), "not checked yet is not a failure").toEqual({ ok: true });
    const d = W.describe("cxone", "cxone_failed");
    expect(d.name).toBe("Checkmarx One");
    expect(d.problem).toContain("Checkmarx One API key");
    expect(d.advice).toContain("Check now");
  });
});

test.describe("who may", () => {
  test("a reader of Settings checks; only the connection's own permission checks as a change; the box goes to Settings readers only", async () => {
    const { api: sa, csrf } = await apiLogin("superadmin");
    const admin = await makeParticipant(sa, csrf, `conn-admin-${T}`);
    const watcher = await makeParticipant(sa, csrf, `conn-watch-${T}`);
    const r = await sa.post("/api/admin/roles", { headers: H(csrf), data: { label: `Alerts only ${T}`, scope_mode: "all", permissions: ["ops.alerts"] } });
    expect(r.status(), await r.text()).toBe(200);
    await sa.post(`/api/admin/participants/${admin.id}/role`, { headers: H(csrf), data: { role: "admin" } });
    await sa.patch(`/api/admin/users/${watcher.id}/role`, { headers: H(csrf), data: { role: (await r.json()).role.id } });
    // A failing mail server (the shared server's relay is dead by design), checked by the superadmin.
    const sc = await (await sa.post("/api/admin/connections/check", { headers: H(csrf), data: { topic: "email" } })).json();
    expect(sc.state).toBe("failing");
    expect(sc.fix && sc.fix.topic).toBe("email");
    await sa.dispose();

    const { api: ad, csrf: adc } = await apiLogin(admin.email);
    try {
      const ok = await ad.post("/api/admin/connections/check", { headers: H(adc), data: { topic: "email" } });
      expect(ok.status(), await ok.text()).toBe(200);
      const asChange = await ad.post("/api/admin/connections/check", { headers: H(adc), data: { topic: "email", after_change: true } });
      expect(asChange.status(), "an admin cannot change the mail server, so cannot check as a change").toBe(403);
      expect((await asChange.json()).permission).toBe("ops.smtp");
      expect((await ad.post("/api/admin/connections/check", { headers: H(adc), data: { topic: "nope" } })).status()).toBe(400);
      expect((await ad.post("/api/admin/connections/check", { headers: H(adc), data: { topic: "email", after_change: "yes" } })).status()).toBe(400);
      const al = await (await ad.get("/api/admin/alerts")).json();
      expect(al.connections.email.state).toBe("failing");
      expect(al.connections.email.fix, "a reader of Settings gets the box").toBeTruthy();
    } finally { await ad.dispose(); }

    const { api: w, csrf: wc } = await apiLogin(watcher.email);
    try {
      const al = await (await w.get("/api/admin/alerts")).json();
      expect(al.connections.email.state, "the state reaches an alerts reader").toBe("failing");
      expect(al.connections.email.fix, "the box (naming the server) does not").toBeUndefined();
      expect(JSON.stringify(al.connections)).not.toContain("localhost");
      expect((await w.get("/api/admin/connections")).status(), "the Settings read is refused").toBe(403);
      expect((await w.post("/api/admin/connections/check", { headers: H(wc), data: { topic: "email" } })).status()).toBe(403);
    } finally { await w.dispose(); }
  });
});
