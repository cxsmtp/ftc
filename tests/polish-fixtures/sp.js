"use strict";
// @ts-check
//
// Polish-capture fixture for the Get help screens of .claude/screens.json: the
// Support queue, the team's request dialog and the requester's dialog. Run it
// after `apiLogin <who>` and before `goto /`.
//
// On a PARTICIPANT's page session (Get help) it raises the requests as that
// participant, on the page's own session: signing the same person in anywhere
// else would end the page's session (one session per principal). On the
// SUPERADMIN's page session (the Support queue) it raises them as the seeded bob
// on a session of its own, then answers the case as the page's superadmin.
// Requests stay: a request belongs to its account, and the capture server is
// wiped with the file.

const CASE = { kind: "case", priority: "high", subject: "The leaderboard shows yesterday's scores", text: "Since this morning the leaderboard has not moved.\nMy last two answers are not counted." };
const IDEA = { kind: "enhancement", subject: "Let me download my certificate as a PNG", text: "A PNG would be easier to share on chat tools." };

async function _raise(api, csrf) {
  const h = { "x-csrf-token": csrf, "content-type": "application/json" };
  const c = await api.post("/api/support", { headers: h, data: CASE });
  if (c.status() !== 201) throw new Error(`supportRequests: case: ${c.status()} ${await c.text()}`);
  const e = await api.post("/api/support", { headers: h, data: IDEA });
  if (e.status() !== 201) throw new Error(`supportRequests: enhancement: ${e.status()} ${await e.text()}`);
  return (await c.json()).request.id;
}

module.exports = {
  /** Two requests (a case with an answer where the page is the superadmin's, an enhancement). Returns { id }: the case's number. */
  async supportRequests({ page }) {
    const api = page.request;
    const csrf = async () => (await (await api.get("/api/csrf-token")).json()).csrfToken;
    const me = await api.get("/api/admin/me");
    const isSuper = me.ok() && (await me.json()).isSuperAdmin === true;
    if (!isSuper) return { id: await _raise(api, await csrf()) };
    const { apiLogin } = require("../helpers");
    const b = await apiLogin("bob@acme.com");
    let id;
    try { id = await _raise(b.api, b.csrf); } finally { await b.api.dispose(); }
    const r = await api.post(`/api/admin/support/${id}/messages`, { headers: { "x-csrf-token": await csrf(), "content-type": "application/json" }, data: { text: "Thanks for telling us. We are looking at the scoring queue now." } });
    if (r.status() !== 200) throw new Error(`supportRequests: answer: ${r.status()} ${await r.text()}`);
    return { id };
  },
};
