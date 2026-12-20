"use strict";

// CONNECTION SAFETY (v9.9.0; lib/connection-guard.js): the mail server and the
// default Checkmarx One key, their checks and the notice of a rollback.
//
//   GET  /api/admin/connections               each connection's state and, when
//                                              failing, its "How to fix it" box
//                                              (settings.view)
//   POST /api/admin/connections/check         check one now: {topic: "email" |
//                                              "cxone", after_change?}. With
//                                              `after_change` (Settings, right
//                                              after a save; only a holder of the
//                                              connection's own permission, who
//                                              could have made the change), a
//                                              failure puts the last known good
//                                              connection back (settings.view;
//                                              ops.smtp / ops.cxone for
//                                              after_change)
//   POST /api/admin/connection-notices/:id/seen dismiss a rollback notice for
//                                              this admin only (ops.alerts; the
//                                              acting admin's own view, so not
//                                              audited, like dismissing an alert
//                                              for oneself)
//
// The states also ride the alerts poll (GET /api/admin/alerts), which is what
// the header chips read; nothing here adds a timer.

const { requireAdmin, requirePermission, csrfProtection, rateLimit, adminAuthzDenied } = require("../lib/middleware");
const { reqContext } = require("../lib/audit");
const { actorPermissions } = require("../lib/rbac");
const guard = require("../lib/connection-guard");

const TOPIC_PERMISSION = Object.freeze({ email: "ops.smtp", cxone: "ops.cxone" });

module.exports = function register(app) {
  const checkLimit = rateLimit(60_000, 12, "connection-check");

  app.get("/api/admin/connections", requireAdmin, requirePermission("settings.view"), (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({ email: guard.smtpStatus(), cxone: guard.cxoneStatus() });
  });

  app.post("/api/admin/connections/check", requireAdmin, requirePermission("settings.view"), checkLimit, csrfProtection, async (req, res) => {
    const topic = req.body?.topic;
    if (typeof topic !== "string" || !Object.prototype.hasOwnProperty.call(TOPIC_PERMISSION, topic)) {
      return res.status(400).json({ error: "Name the connection to check: email or cxone.", code: "connection_topic_invalid" });
    }
    const afterChange = req.body?.after_change;
    if (afterChange !== undefined && typeof afterChange !== "boolean") {
      return res.status(400).json({ error: "after_change must be true or false.", code: "connection_check_invalid" });
    }
    if (afterChange && (req.session?.impersonator || !actorPermissions(req).perms.has(TOPIC_PERMISSION[topic]))) {
      return res.status(403).json({ error: "Only someone who may change this connection can check it as a change.", code: "permission_denied", permission: TOPIC_PERMISSION[topic] });
    }
    const ctx = reqContext(req);
    // A rollback is a write made after the check's await: the guard re-asks this,
    // synchronously, right before it, and rolls nothing back on a refusal.
    const recheck = () => !adminAuthzDenied(req, { perm: TOPIC_PERMISSION[topic] });
    const out = topic === "email"
      ? await guard.checkSmtp({ afterChange: !!afterChange, ctx, recheck })
      : await guard.checkCxOne({ afterChange: !!afterChange, ctx, recheck });
    res.set("Cache-Control", "no-store");
    res.json({ topic, ...out });
  });

  app.post("/api/admin/connection-notices/:id/seen", requireAdmin, requirePermission("ops.alerts"), csrfProtection, (req, res) => {
    const id = String(req.params.id || "");
    if (!/^[0-9a-f]{16}$/.test(id) || !guard.markNoticeSeen(id, guard.actorKey(req))) {
      return res.status(404).json({ error: "There is no such notice.", code: "connection_notice_not_found" });
    }
    res.json({ ok: true });
  });
};
