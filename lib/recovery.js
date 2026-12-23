"use strict";

// UPDATE & RECOVERY (Settings → Update & recovery; routes/admin-misc.js).
//
// Two things a superadmin can do when the platform misbehaves, without a shell
// on the server:
//
//   • Restart it. The route answers, then runs the ordinary SIGTERM drain
//     (server.js gracefulShutdown) and exits 0. Something must start it again,
//     so it is offered only where a supervisor is known to: a container (Docker
//     writes /.dockerenv, Podman /run/.containerenv; the Quadlet unit says
//     Restart=always, compose `restart: unless-stopped`) or a systemd service
//     (systemd sets INVOCATION_ID). RESTART_SUPPORTED=1 or 0 overrides the
//     guess, for a supervisor it cannot see (pm2, runit) or to switch it off.
//     The session secret is random every boot, so a restart signs everyone out.
//
//   • Download a troubleshooting report: what is running and how it is, as plain
//     text to attach to a support request. It holds NO personal data: no names,
//     addresses, answers, log lines, hostnames or keys. Log lines are left out
//     on purpose: their text can carry any of those.
//
// This module is pure (no db, no config): the route gathers the facts.

const fs = require("fs");

/**
 * Who would start the server again after it exits: "setting" (RESTART_SUPPORTED=1),
 * "container", "systemd", or null (nothing known: the restart is not offered).
 * RESTART_SUPPORTED=0 (or false/no/off) switches it off whatever is found.
 */
function restartSupervisor(env = process.env, exists = fs.existsSync) {
  const set = String(env.RESTART_SUPPORTED == null ? "" : env.RESTART_SUPPORTED).trim().toLowerCase();
  if (["0", "false", "no", "off"].includes(set)) return null;
  if (["1", "true", "yes", "on"].includes(set)) return "setting";
  const has = (p) => { try { return exists(p) === true; } catch { return false; } };
  if (has("/run/.containerenv") || has("/.dockerenv")) return "container";
  if (String(env.INVOCATION_ID || "").trim()) return "systemd";
  return null;
}

// The words for one fact: a boolean or a null reads as yes / no / unknown.
const _yn = (v, yes = "yes", no = "no") => (v === true ? yes : v === false ? no : "unknown");
const _num = (v, unit) => (typeof v === "number" && Number.isFinite(v) ? `${v}${unit ? ` ${unit}` : ""}` : "unknown");
// Only short plain text reaches the report: control characters, and anything
// past 200 characters, are cut, so no fact can fake a line or a section.
function _txt(v) {
  if (v == null || v === "") return "unknown";
  // eslint-disable-next-line no-control-regex
  return String(v).replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, 200);
}

/**
 * The report's text. `f` is the facts the route read: version, build, node,
 * started_at, uptime_seconds, now, health {integrity, schema, maintenance},
 * mail {configured, healthy, checked_at}, disk {data_free_gib, uploads_free_gib},
 * database_size_mib, backups (the system-health shape), app_backups (the
 * app's own: count, newest_at, encryption, key_saved, last_ok, last_at,
 * interval_hours, restore_waiting), retention_days,
 * restart_supervisor, counts {accounts, admins, events_live, events_upcoming,
 * events_ended}, settings {approval, platform_look}, watchdog (its status()),
 * watchdog_events [{at, type, check, code}], server_errors_15min.
 */
function buildTroubleshootingReport(f) {
  const L = [];
  const h = f.health || {};
  const m = f.mail || {};
  const d = f.disk || {};
  const c = f.counts || {};
  const s = f.settings || {};
  const b = f.build || {};
  L.push("TROUBLESHOOTING REPORT");
  L.push("This report holds no names, email addresses, answers, log lines, hostnames or keys.");
  L.push(`Made at: ${_txt(f.now)}`);
  L.push("");
  L.push("[Running]");
  L.push(`Version: ${_txt(f.version)}`);
  L.push(`Build commit: ${_txt(b.commit)}`);
  L.push(`Built at: ${_txt(b.built_at)}`);
  L.push(`Release channel: ${_txt(b.channel)}`);
  L.push(`Node.js: ${_txt(f.node)}`);
  L.push(`Server started: ${_txt(f.started_at)}`);
  L.push(`Running for: ${_num(f.uptime_seconds, "s")}`);
  L.push(`Restart from Settings: ${f.restart_supervisor ? `available (${_txt(f.restart_supervisor)})` : "not available"}`);
  L.push("");
  L.push("[Health]");
  L.push(`Database check at start-up: ${_yn(h.integrity, "passed", "FAILED")}`);
  L.push(`Database tables: ${_yn(h.schema, "complete", "INCOMPLETE")}`);
  L.push(`Maintenance mode: ${_yn(h.maintenance, "on", "off")}`);
  L.push(`Email: ${m.configured === false ? "off (no mail server set)" : `relay ${_yn(m.healthy, "answering", "NOT ANSWERING")}`}`);
  L.push(`Email relay last checked: ${_txt(m.checked_at)}`);
  L.push(`Server errors (5xx) in the last 15 minutes: ${_num(f.server_errors_15min)}`);
  L.push("");
  L.push("[Watchdog]");
  const w = f.watchdog;
  if (!w) L.push("Not available");
  else {
    L.push(`Last check: ${w.paused === "maintenance" ? "paused (maintenance mode)" : _txt(w.last_run_at)}`);
    for (const ch of Array.isArray(w.checks) ? w.checks : []) {
      let line = `${_txt(ch.name || ch.check)}: ${_txt(ch.state)}`;
      if (ch.skipped) line += ` (${_txt(ch.skipped)})`;
      if (ch.problem) line += ` — ${_txt(ch.problem)}`;
      if (ch.since) line += ` since ${_txt(ch.since)}`;
      if (ch.repaired_at) line += `; last fixed itself ${_txt(ch.repaired_at)}`;
      L.push(line);
    }
  }
  const evs = Array.isArray(f.watchdog_events) ? f.watchdog_events : [];
  L.push(`Recent watchdog records (${evs.length}):`);
  for (const e of evs) L.push(`  ${_txt(e.at)}  ${_txt(e.type)}  ${_txt(e.check)}${e.code ? ` (${_txt(e.code)})` : ""}`);
  L.push("");
  L.push("[Storage and backups]");
  L.push(`Data volume free: ${_num(d.data_free_gib, "GiB")}`);
  L.push(`Uploads volume free: ${_num(d.uploads_free_gib, "GiB")}`);
  L.push(`Database size: ${_num(f.database_size_mib, "MiB")}`);
  const bk = f.backups || {};
  if (bk.visible !== true) L.push(`Backups: not visible to the app${bk.reason ? ` (${_txt(bk.reason)})` : ""}`);
  else {
    L.push(`Backups in the folder: ${_num(bk.count)}`);
    L.push(`Newest backup: ${_txt(bk.newest_at)} (${bk.newest_complete === true ? "complete" : bk.newest_complete === false ? "NOT FINISHED" : "unknown"})`);
  }
  const ab = f.app_backups;
  if (ab) {
    L.push(`Backups made in the app: ${_num(ab.count)} (newest ${_txt(ab.newest_at)}; ${ab.interval_hours > 0 ? `every ${_num(ab.interval_hours, "h")}` : "schedule off"})`);
    L.push(`Backup encryption: ${_txt(ab.encryption)}${ab.encryption === "server_key" ? ` (key ${ab.key_saved === true ? "saved" : "NOT SAVED"})` : ""}`);
    L.push(`Last backup attempt: ${ab.last_ok === true ? "succeeded" : ab.last_ok === false ? "FAILED" : "none yet"}${ab.last_at ? ` at ${_txt(ab.last_at)}` : ""}`);
    L.push(`Restore waiting for the next start: ${_yn(ab.restore_waiting)}`);
  }
  L.push(`Event history kept: ${_num(f.retention_days, "days")}`);
  L.push("");
  L.push("[Use]");
  L.push(`Accounts: ${_num(c.accounts)} (of which admin roles: ${_num(c.admins)})`);
  L.push(`Events: ${_num(c.events_live)} live, ${_num(c.events_upcoming)} upcoming, ${_num(c.events_ended)} ended`);
  L.push(`Account approval required: ${_yn(s.approval)}`);
  L.push(`Platform look: ${_txt(s.platform_look)}`);
  L.push("");
  return L.join("\n");
}

module.exports = { restartSupervisor, buildTroubleshootingReport };
