"use strict";

// AN EVENT'S INVITATIONS: SEE, CANCEL, RE-SEND (routes/invitations.js; owner
// decision, 10 Dec 2026).
//
//   GET  /api/admin/competitions/:id/invitations
//   POST /api/admin/competitions/:id/invitations/:key/cancel
//   POST /api/admin/competitions/:id/invitations/:key/resend
//
// Held here, each by value and beside a control:
//   * SCOPE: an organiser sees only their event's invitations (a decoy event's
//     never), scope before existence (an unknown id is a 403 to them, a 404 to a
//     superadmin), and another organiser's event named by the same invitation is
//     counted, never named; a superadmin is named it.
//   * NO CAPABILITY: no answer carries an invitation id (the registration
//     link): rows are keyed by fingerprint; a failed re-send hands the link back
//     only when the actor may hold it (`linkRevealableFor`).
//   * CANCEL takes this event's part out (the invitation stays live for its
//     other events, less its groups bound to this event), and an invitation naming only this event is dead at EVERY
//     claim door: the lookup, the registration link, the live-invitation lookup
//     by address at sign-up and the sign-in claim of an existing account — each
//     with a live-invitation control through the same door.
//   * RE-SEND: the cooldown (409 with retry_after_ms; a send attempt under ten
//     minutes ago holds it, an older one does not), an opted-out address is
//     never mailed nor stamped, a claimed or cancelled invitation is refused.
//   * the COMPETITOR LOCK binds both writes (the read stays open and says why).
//   * AUDIT: each write records a competition event with the invitation's
//     fingerprint and the request's context, never its id.
// That a re-send really mails once (a capturing relay) is
// tests/event-invitations-delivery.spec.js; the shared server's relay is dead,
// so every send here fails.

const crypto = require("crypto");
const { test, expect, request } = require("./isolated-test");
const { BASE, apiLogin, PARTICIPANT_PASS, registerPost, TEST_DB_PATH, codeLogin } = require("./helpers");
const { H, uniq, makeParticipant, makeCompetition, buildWorld, enrol } = require("./event-admin-helpers");

test.use({ baseURL: BASE });

function sql(fn, readonly = true) {
  const Database = require("better-sqlite3");
  const db = new Database(TEST_DB_PATH, readonly ? { readonly: true } : {});
  try { return fn(db); } finally { db.close(); }
}
const fp = (id) => "if_" + crypto.createHash("sha256").update(String(id)).digest("hex").slice(0, 12);
const invRow = (email) => sql(db => db.prepare("SELECT * FROM invitations WHERE email=? COLLATE NOCASE ORDER BY created_at DESC, rowid DESC").get(email));
const member = (compId, userId) => !!sql(db => db.prepare("SELECT 1 FROM competition_users WHERE competition_id=? AND user_id=?").get(compId, userId));
const userId = (email) => (sql(db => db.prepare("SELECT id FROM users WHERE email=? COLLATE NOCASE").get(email)) || {}).id || null;
const compEvents = (compId, type) => sql(db => db.prepare("SELECT details FROM competition_events WHERE competition_id=? AND event_type=? ORDER BY rowid").all(compId, type)).map(r => JSON.parse(r.details || "{}"));

async function invite(api, csrf, emails, competitionIds) {
  const r = await api.post("/api/admin/invitations", { headers: H(csrf), data: { emails, competitionIds } });
  expect(r.ok(), `invite: ${r.status()} ${await r.text()}`).toBeTruthy();
  return r.json();
}
async function list(api, compId) {
  const r = await api.get(`/api/admin/competitions/${compId}/invitations`);
  return { status: r.status(), body: await r.json().catch(() => ({})), text: await r.text() };
}
async function act(api, csrf, compId, key, what) {
  const r = await api.post(`/api/admin/competitions/${compId}/invitations/${key}/${what}`, { headers: H(csrf), data: {} });
  return { status: r.status(), body: await r.json().catch(() => ({})), text: await r.text() };
}
/** A sign-up through the real doors in a browser of its own. */
async function signUp(email, extra = {}) {
  const anon = await request.newContext({ baseURL: BASE });
  try {
    const csrf = (await (await anon.get("/api/csrf-token")).json()).csrfToken;
    const r = await registerPost(anon, "/api/register", {
      headers: H(csrf), keepState: true,
      data: { email, password: PARTICIPANT_PASS, firstName: "Inv", lastName: "Itee", company: "Acme", title: "Engineer", country: "GB", timezone: "Europe/London", ...extra },
    });
    return { status: r.status(), text: await r.text() };
  } finally { await anon.dispose(); }
}
const addr = (label) => `inv-${uniq(label)}@acme.com`.toLowerCase();

test.describe("an event's invitations", () => {
  let W;
  test.beforeAll(async () => {
    test.setTimeout(240_000);
    W = await buildWorld();
  });

  test("the list is the event's own, keyed by fingerprint, scope before existence", async () => {
    const a = addr("only-mine"), b = addr("only-theirs"), c = addr("both");
    await invite(W.sa, W.saCsrf, [a], [W.mine.id]);
    await invite(W.sa, W.saCsrf, [b], [W.theirs.id]);
    await invite(W.sa, W.saCsrf, [c], [W.mine.id, W.theirs.id]);
    const ids = [a, b, c].map(e => invRow(e).id);
    expect(invRow(a).last_sent_at, "the first send stamps the re-send clock").toBeTruthy();

    const mine = await list(W.eaApi, W.mine.id);
    expect(mine.status, mine.text).toBe(200);
    const emails = mine.body.invitations.map(r => r.email);
    expect(emails).toEqual(expect.arrayContaining([a, c]));
    expect(emails, "the decoy event's invitation is not listed").not.toContain(b);
    const rowA = mine.body.invitations.find(r => r.email === a);
    expect(rowA.key).toBe(fp(ids[0]));
    expect(rowA.status, "the dead relay left it undelivered").toBe("undelivered");
    expect(rowA.cancel_removes_whole).toBe(true);
    const rowC = mine.body.invitations.find(r => r.email === c);
    expect(rowC.other_events, "another organiser's event is not named to them").toEqual([]);
    expect(rowC.other_events_withheld).toBe(1);
    expect(rowC.cancel_removes_whole).toBe(false);
    for (const id of ids) expect(mine.text, "no invitation id (capability) in the list").not.toContain(id);
    expect(mine.text).not.toMatch(/register\?invitation=/);

    // CONTROL: a superadmin is named the other event.
    const saMine = await list(W.sa, W.mine.id);
    expect(saMine.body.invitations.find(r => r.email === c).other_events).toEqual([W.theirs.name]);

    // Scope before existence.
    const out = await list(W.eaApi, W.theirs.id);
    expect(out.status).toBe(403);
    expect(out.body.code).toBe("event_admin_out_of_scope");
    const unknown = crypto.randomUUID();
    expect((await list(W.eaApi, unknown)).status, "an unknown id is the same refusal to an organiser").toBe(403);
    expect((await list(W.sa, unknown)).status, "CONTROL: a superadmin is told it does not exist").toBe(404);
    expect((await list(W.zeroApi, W.mine.id)).status, "an organiser of no event").toBe(403);
    // A decoy's invitation key through MY event: not found there; through its own: refused.
    expect((await act(W.eaApi, W.eaCsrf, W.mine.id, fp(ids[1]), "cancel")).status).toBe(404);
    expect((await act(W.eaApi, W.eaCsrf, W.theirs.id, fp(ids[1]), "cancel")).status).toBe(403);
    expect(invRow(b).used_at, "the decoy's invitation is untouched").toBeNull();
  });

  test("cancel takes this event's part out; the invitation stays live for its other events", async () => {
    const c = addr("partial");
    await invite(W.sa, W.saCsrf, [c], [W.mine.id, W.theirs.id]);
    const id = invRow(c).id;
    const r = await act(W.eaApi, W.eaCsrf, W.mine.id, fp(id), "cancel");
    expect(r.status, r.text).toBe(200);
    expect(r.body.cancelled).toBe("this_event");
    const row = invRow(c);
    expect(row.used_at, "still live").toBeNull();
    expect(JSON.parse(row.competition_ids)).toEqual([W.theirs.id]);
    expect(JSON.parse(row.cancelled_competition_ids)).toEqual([W.mine.id]);
    expect((await list(W.eaApi, W.mine.id)).body.invitations.find(x => x.email === c).status).toBe("cancelled");
    expect((await list(W.sa, W.theirs.id)).body.invitations.find(x => x.email === c).status, "live in the other event").toBe("undelivered");
    // Again: already cancelled, no change.
    const again = await act(W.eaApi, W.eaCsrf, W.mine.id, fp(id), "cancel");
    expect(again.body.already_cancelled).toBe(true);
    // The registration link still joins the other event, never this one.
    const su = await signUp(c, { invitationId: id });
    expect(su.status, su.text).toBe(200);
    const uid = userId(c);
    expect(member(W.theirs.id, uid), "joined the event still on the invitation").toBe(true);
    expect(member(W.mine.id, uid), "never the cancelled event").toBe(false);
    // Joined: no cancel (the person is a member), and the row says so.
    const late = await act(W.sa, W.saCsrf, W.theirs.id, fp(id), "cancel");
    expect(late.status).toBe(409);
    expect(late.body.code).toBe("invitation_already_claimed");
    expect((await list(W.sa, W.theirs.id)).body.invitations.find(x => x.email === c).status).toBe("joined");
    // Audit: the fingerprint and the request context, never the id.
    const ev = compEvents(W.mine.id, "invitation_cancelled").find(d => d.email === c);
    expect(ev).toMatchObject({ invitation_fp: fp(id), cancelled: "this_event" });
    expect(ev.ip, "the request's context").toBeTruthy();
    expect(JSON.stringify(compEvents(W.mine.id, "invitation_cancelled"))).not.toContain(id);
  });

  test("a part cancel also takes off the invitation its groups bound to this event", async () => {
    // Owner decision (11 Dec 2026): else the claim adds the person to the group
    // and group sync enrols them in the event cancelled for them. Groups planted
    // and bound by SQL: the group doors are not under test here.
    const mkGroup = (label, compIds) => {
      const id = crypto.randomUUID(), name = uniq("g-" + label);
      sql(db => {
        db.prepare("INSERT INTO groups (id, name, name_key, created_at, created_by) VALUES (?,?,?,?,?)").run(id, name, name.toLowerCase(), new Date().toISOString(), "superadmin");
        for (const c of compIds) db.prepare("INSERT INTO competition_groups (competition_id, group_id, assigned_by, assigned_at) VALUES (?,?,?,?)").run(c, id, "superadmin", new Date().toISOString());
      }, false);
      return id;
    };
    const gMine = mkGroup("mine", [W.mine.id]), gTheirs = mkGroup("theirs", [W.theirs.id]), gFree = mkGroup("free", []);
    const inGroup = (gid, uid) => !!sql(db => db.prepare("SELECT 1 FROM group_members WHERE group_id=? AND user_id=?").get(gid, uid));
    const plant = (email, groupIds) => { const id = crypto.randomUUID(); sql(db => db.prepare("INSERT INTO invitations (id, email, competition_ids, group_ids, invited_by, created_at, last_send_success) VALUES (?,?,?,?,?,?,1)").run(id, email, JSON.stringify([W.mine.id, W.theirs.id]), JSON.stringify(groupIds), "superadmin", new Date().toISOString()), false); return id; };

    const a = addr("part-groups");
    const id = plant(a, [gMine, gTheirs, gFree]);
    const r = await act(W.sa, W.saCsrf, W.mine.id, fp(id), "cancel");
    expect(r.status, r.text).toBe(200);
    expect(r.body).toMatchObject({ cancelled: "this_event", groups_removed: 1 });
    expect(JSON.parse(invRow(a).group_ids), "only the group bound to this event comes off").toEqual([gTheirs, gFree]);
    const ev = compEvents(W.mine.id, "invitation_cancelled").find(d => d.email === a);
    expect(ev).toMatchObject({ invitation_fp: fp(id), cancelled: "this_event", groups_removed: 1 });
    // The link still joins the other event and its groups, never this event.
    expect((await signUp(a, { invitationId: id })).status).toBe(200);
    const uid = userId(a);
    await expect.poll(() => member(W.theirs.id, uid), { message: "joined the event still on it" }).toBe(true);
    expect(inGroup(gTheirs, uid) && inGroup(gFree, uid), "CONTROL: the other groups are still added").toBe(true);
    expect(inGroup(gMine, uid), "never the group bound to the cancelled event").toBe(false);
    expect(member(W.mine.id, uid), "so group sync never enrols them here").toBe(false);

    // A part cancel with no group bound here takes none (no groups_removed).
    const b = addr("part-nogroups");
    const bId = plant(b, [gTheirs]);
    const rb = await act(W.eaApi, W.eaCsrf, W.mine.id, fp(bId), "cancel");
    expect(rb.status, "a group out of the organiser's reach but not taken does not refuse").toBe(200);
    expect(rb.body.groups_removed).toBeUndefined();
    expect(JSON.parse(invRow(b).group_ids)).toEqual([gTheirs]);

    // Scope: a group bound here AND to another organiser's event is not theirs
    // to take away.
    const gShared = mkGroup("shared", [W.mine.id, W.theirs.id]);
    const c = addr("part-shared");
    const cId = plant(c, [gShared]);
    const row = (await list(W.eaApi, W.mine.id)).body.invitations.find(x => x.email === c);
    expect(row.can_cancel, "the list does not offer it").toBe(false);
    expect(row.cancel_refusal).toMatch(/group you do not manage/);
    const rc = await act(W.eaApi, W.eaCsrf, W.mine.id, fp(cId), "cancel");
    expect(rc.status).toBe(409);
    expect(rc.body.code).toBe("invitation_groups_outside_scope");
    expect(JSON.parse(invRow(c).competition_ids), "nothing changed").toEqual([W.mine.id, W.theirs.id]);
    const rcSa = await act(W.sa, W.saCsrf, W.mine.id, fp(cId), "cancel");
    expect(rcSa.body, "CONTROL: a superadmin may").toMatchObject({ cancelled: "this_event", groups_removed: 1 });
    expect(JSON.parse(invRow(c).group_ids)).toEqual([]);
  });

  test("a whole cancel closes every claim door (each beside a live control)", async () => {
    // (1) the lookup and (2) the registration link.
    const dead = addr("dead-link"), live = addr("live-link");
    await invite(W.eaApi, W.eaCsrf, [dead, live], [W.mine.id]);
    const deadId = invRow(dead).id, liveId = invRow(live).id;
    const r = await act(W.eaApi, W.eaCsrf, W.mine.id, fp(deadId), "cancel");
    expect(r.body.cancelled, r.text).toBe("invitation");
    expect(invRow(dead).cancelled_at).toBeTruthy();
    expect((await W.sa.get(`/api/invitations/${deadId}`)).status(), "the lookup answers not found").toBe(404);
    expect((await W.sa.get(`/api/invitations/${liveId}`)).status(), "CONTROL: a live one answers").toBe(200);
    const su = await signUp(dead, { invitationId: deadId });
    expect(su.status, "the registration link is refused").toBe(409);
    const suLive = await signUp(live, { invitationId: liveId });
    expect(suLive.status, suLive.text).toBe(200);
    expect(member(W.mine.id, userId(live)), "CONTROL: a live link enrols").toBe(true);

    // (3) the live-invitation lookup by address at sign-up (no link in hand).
    const byAddr = addr("by-address"), byAddrLive = addr("by-address-live");
    await invite(W.eaApi, W.eaCsrf, [byAddr, byAddrLive], [W.mine.id]);
    await act(W.eaApi, W.eaCsrf, W.mine.id, fp(invRow(byAddr).id), "cancel");
    expect((await signUp(byAddr)).status).toBe(200);
    expect(member(W.mine.id, userId(byAddr)), "a cancelled invitation does not join them").toBe(false);
    expect(invRow(byAddr).user_id, "nor is it claimed").toBeNull();
    expect((await signUp(byAddrLive)).status).toBe(200);
    expect(member(W.mine.id, userId(byAddrLive)), "CONTROL: the live one does").toBe(true);

    // (4) the sign-in claim of an existing account (an invitation stored before
    // the account existed: planted as tests/invitation-claim.api.spec.js does).
    const p = await makeParticipant(W.sa, W.saCsrf, "claim-dead"), q = await makeParticipant(W.sa, W.saCsrf, "claim-live");
    const plant = (email) => { const id = crypto.randomUUID(); sql(db => db.prepare("INSERT INTO invitations (id, email, competition_ids, group_ids, invited_by, created_at, last_send_success) VALUES (?,?,?,?,?,?,1)").run(id, email, JSON.stringify([W.mine.id]), "[]", "superadmin", new Date().toISOString()), false); return id; };
    const pid = plant(p.email), qid = plant(q.email);
    expect((await act(W.eaApi, W.eaCsrf, W.mine.id, fp(pid), "cancel")).body.cancelled).toBe("invitation");
    for (const who of [p, q]) {
      const ctx = await request.newContext({ baseURL: BASE });
      try { const r2 = await codeLogin(ctx, who.email); expect(r2.ok(), `sign in ${who.email}`).toBeTruthy(); } finally { await ctx.dispose(); }
    }
    expect(member(W.mine.id, p.id), "the cancelled invitation is not claimed at sign-in").toBe(false);
    expect(sql(db => db.prepare("SELECT user_id FROM invitations WHERE id=?").get(pid)).user_id).toBeNull();
    await expect.poll(() => member(W.mine.id, q.id), { message: "CONTROL: a live one is" }).toBe(true);
    expect(sql(db => db.prepare("SELECT user_id FROM invitations WHERE id=?").get(qid)).user_id).toBe(q.id);
  });

  test("re-send: link only for an actor who may hold it, the cooldown, opt-out, closed invitations", async () => {
    const a = addr("resend-mine"), c = addr("resend-both");
    await invite(W.sa, W.saCsrf, [a], [W.mine.id]);
    await invite(W.sa, W.saCsrf, [c], [W.mine.id, W.theirs.id]);
    const aId = invRow(a).id, cId = invRow(c).id;
    // The first send stamped the clock: within ten minutes the re-send waits.
    const soon = await act(W.eaApi, W.eaCsrf, W.mine.id, fp(aId), "resend");
    expect(soon.status, soon.text).toBe(409);
    expect(soon.body.code).toBe("invitation_resend_too_soon");
    expect(soon.body.retry_after_ms).toBeGreaterThan(9 * 60_000);
    expect(soon.body.retry_after_ms).toBeLessThanOrEqual(10 * 60_000);
    // Eleven minutes on, it goes (and fails: the shared relay is dead).
    const back = (email) => sql(db => db.prepare("UPDATE invitations SET last_sent_at=? WHERE email=? COLLATE NOCASE AND used_at IS NULL").run(new Date(Date.now() - 11 * 60_000).toISOString(), email), false);
    back(a); back(c);
    const before = invRow(a).last_sent_at;
    const r = await act(W.eaApi, W.eaCsrf, W.mine.id, fp(aId), "resend");
    expect(r.status, r.text).toBe(200);
    expect(r.body).toMatchObject({ ok: true, sent: false, reason: "send_failed" });
    expect(r.body.link, "wholly the organiser's: the link to share by hand").toContain(aId);
    expect(invRow(a).last_sent_at, "a failed send lifts its own hold").toBe(before);
    const rc = await act(W.eaApi, W.eaCsrf, W.mine.id, fp(cId), "resend");
    expect(rc.body).toMatchObject({ sent: false, reason: "send_failed", linkWithheld: true });
    expect(rc.text, "another organiser's event on it: no link").not.toContain(cId);
    back(c);
    const rcSa = await act(W.sa, W.saCsrf, W.mine.id, fp(cId), "resend");
    expect(rcSa.body.link, "CONTROL: a superadmin gets it").toContain(cId);
    const ev = compEvents(W.mine.id, "invitation_resent").filter(d => d.email === a);
    expect(ev.length).toBe(1);
    expect(ev[0]).toMatchObject({ invitation_fp: fp(aId) });
    expect(ev[0].ip).toBeTruthy();
    expect(JSON.stringify(ev)).not.toContain(aId);

    // Opted out: listed as such, never mailed, never stamped.
    const o = addr("opted-out");
    await invite(W.sa, W.saCsrf, [o], [W.mine.id]);
    back(o);
    sql(db => db.prepare("INSERT INTO unsubscribed_emails (email, unsubscribed_at) VALUES (?,?)").run(o, new Date().toISOString()), false);
    const stamped = invRow(o).last_sent_at;
    const row = (await list(W.eaApi, W.mine.id)).body.invitations.find(x => x.email === o);
    expect(row.status).toBe("opted_out");
    expect(row.can_resend).toBe(false);
    expect(row.resend_refusal).toMatch(/opted out/);
    const mailsBefore = sql(db => db.prepare("SELECT COUNT(*) n FROM orphan_events WHERE event_type IN ('email_sent','email_suppressed') AND details LIKE ?").get(`%${o}%`)).n;
    const ro = await act(W.eaApi, W.eaCsrf, W.mine.id, fp(invRow(o).id), "resend");
    expect(ro.body).toMatchObject({ ok: true, sent: false, reason: "unsubscribed" });
    expect(invRow(o).last_sent_at, "nothing stamped").toBe(stamped);
    expect(sql(db => db.prepare("SELECT COUNT(*) n FROM orphan_events WHERE event_type IN ('email_sent','email_suppressed') AND details LIKE ?").get(`%${o}%`)).n, "no send attempted").toBe(mailsBefore);

    // Cancelled: refused.
    await act(W.eaApi, W.eaCsrf, W.mine.id, fp(aId), "cancel");
    const rx = await act(W.eaApi, W.eaCsrf, W.mine.id, fp(aId), "resend");
    expect(rx.status).toBe(409);
    expect(rx.body.code).toBe("invitation_not_live");
  });

  test("a competitor may read the list but neither cancel nor re-send", async () => {
    const compete = await makeCompetition(W.sa, W.saCsrf, "inv-compete", { staff_compete: true });
    const actor = await makeParticipant(W.sa, W.saCsrf, "inv-competitor");
    await enrol(W.sa, W.saCsrf, compete.id, [actor.id]);
    const pr = await W.sa.post(`/api/admin/participants/${actor.id}/role`, { headers: H(W.saCsrf), data: { role: "admin" } });
    expect(pr.ok(), await pr.text()).toBeTruthy();
    const e = addr("compete");
    await invite(W.sa, W.saCsrf, [e], [compete.id]);
    const key = fp(invRow(e).id);
    const l = await apiLogin(actor.email, PARTICIPANT_PASS);
    try {
      const g = await list(l.api, compete.id);
      expect(g.status, g.text).toBe(200);
      expect(g.body.can_manage).toBe(false);
      expect(g.body.manage_refusal).toBeTruthy();
      expect(g.body.invitations.find(x => x.email === e).can_cancel).toBe(false);
      for (const what of ["cancel", "resend"]) {
        const r = await act(l.api, l.csrf, compete.id, key, what);
        expect(r.status, `${what}: ${r.text}`).toBe(403);
        expect(r.body.code).toBe("competitor_cannot_edit");
      }
      expect(invRow(e).used_at, "nothing changed").toBeNull();
      // CONTROL: the same admin on an event they do not compete in.
      const other = addr("not-compete");
      await invite(W.sa, W.saCsrf, [other], [W.mine.id]);
      const ok = await act(l.api, l.csrf, W.mine.id, fp(invRow(other).id), "cancel");
      expect(ok.status, ok.text).toBe(200);
    } finally { await l.api.dispose(); }
  });
});
