"use strict";
// "HOW TO FIX IT" — every connection failure the platform reports to an admin
// (the mail server, the default Checkmarx One key) is explained by ONE function
// here, as the same shape everywhere it is shown (Settings, the header chips,
// a rollback notice):
//
//   { topic, code, problem, steps: [..], facts: [{label, value}] }
//
//   problem  one fixed sentence saying what went wrong, in words;
//   steps    what to do, the most likely fix first;
//   facts    what was tried (host, port, security, the server's reply code…).
//
// NEVER A SECRET: no password, no username (half a credential), no API key,
// no token. A relay's own reply text is included only through the caller's
// already-redacted error text (lib/email.js _relayErrorText), capped here too.
// Pure: no I/O (lib/best-effort.js requires nothing at load), so the routes,
// the guard and a spec share it.

const { swallowed } = require("./best-effort");

const REPLY_MAX = 200;

function _txt(v) { return String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]+/g, " ").trim(); }

const SMTP_SECURITY_WORDS = Object.freeze({ starttls: "STARTTLS", tls: "TLS (implicit)", none: "None" });

/**
 * Classify a mail-server failure. `err` is what nodemailer threw (or the
 * `{code, responseCode, command, message}` a caller kept of it); `cfg` the relay
 * tried (`host`, `port`, `security`, `username`, `sender`).
 */
function explainSmtpError(err, cfg = {}) {
  const e = err || {};
  const code = _txt(e.code).toUpperCase();
  const rc = Number(e.responseCode) || null;
  const cmd = _txt(e.command).toUpperCase();
  const msg = _txt(e.message).slice(0, REPLY_MAX);
  const port = Number(cfg.port) || null;
  const sec = cfg.security;
  let k = "unknown";
  if (code === "MAIL_OFF") k = "mail_off";
  else if (/ENOTFOUND|EAI_AGAIN|EDNS/.test(code) || /getaddrinfo/i.test(msg)) k = "dns";
  else if (/ECONNREFUSED/.test(code) || /ECONNREFUSED/.test(msg)) k = "refused";
  else if (/STARTTLS|requireTLS/i.test(msg) && !/certificate/i.test(msg)) k = "tls_required";
  else if (/wrong version number|ssl3_get_record|packet length too long|EPROTO/i.test(msg + " " + code)) k = "tls_mismatch";
  else if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|certificate|altnames/i.test(code + " " + msg)) k = "tls_certificate";
  else if (code === "EAUTH" || rc === 535 || rc === 534 || rc === 454 && cmd.startsWith("AUTH")) k = "auth";
  else if (rc === 530) k = "auth_required";
  else if (code === "EENVELOPE" || ((rc === 550 || rc === 553 || rc === 554 || rc === 501) && /MAIL/.test(cmd))) k = "sender_refused";
  else if (/ETIMEDOUT|ETIMEOUT|ESOCKET|ECONNRESET|EHOSTUNREACH|ENETUNREACH|timeout/i.test(code + " " + msg)) k = "timeout";

  const P = {
    mail_off: "No mail server is set, so nothing is being sent.",
    dns: "This server could not find the mail server's address.",
    refused: "The mail server's address answered, but nothing accepted mail on that port.",
    timeout: "The mail server did not answer in time.",
    tls_required: "The mail server would not switch to an encrypted connection, so nothing was sent.",
    tls_mismatch: "The security setting does not match what the mail server expects on that port.",
    tls_certificate: "The mail server's certificate could not be trusted.",
    auth: "The mail server refused the username or password.",
    auth_required: "The mail server wants a username and password.",
    sender_refused: "The mail server refused the sender address.",
    unknown: "The mail server did not accept the connection.",
  };
  const S = {
    mail_off: ["Open Settings → Email (SMTP) and enter your mail server's details, then send a test email."],
    dns: ["Check the server address for a typo (for example smtp.office365.com).", "If the address is right, ask your network team whether this server can look up outside addresses (DNS)."],
    refused: ["Check the port: 587 is usual with STARTTLS, 465 with TLS (implicit), 25 for an internal relay.", "Ask your mail team whether the mail server accepts connections from this server's address."],
    timeout: ["Ask your network team to allow outgoing connections from this server to the mail server on that port; a firewall usually drops them silently.", "Check the server address and port.", "If it worked before, the mail server may be busy or down: try again in a few minutes."],
    tls_required: ["Use a mail server that offers STARTTLS, or port 465 with security set to TLS (implicit).", "For a local test relay only, the operator can set SMTP_ALLOW_PLAINTEXT=1."],
    tls_mismatch: [port === 465 ? "Port 465 expects TLS (implicit): set security to TLS (implicit)." : "On port 587 or 25, set security to STARTTLS; use TLS (implicit) only on port 465.", "Check the port with your mail team."],
    tls_certificate: ["Use the mail server's own name as the address (the one on its certificate), not an IP address or an alias.", "If your company inspects traffic, ask your network team to let this server reach the mail server directly."],
    auth: ["Re-enter the password (it is not shown) and check the username; many servers want the full address as the username.", "If the account uses two-step sign-in, create an app password for it and use that.", "Ask your mail team whether the account may send through this server (SMTP AUTH may be switched off for it)."],
    auth_required: ["Enter the username and password of an account allowed to send mail.", "Or ask your mail team to allow this server's address to send without signing in."],
    sender_refused: ["Use a sender address the account is allowed to send as (often its own address).", "Ask your mail team to allow sending as this address."],
    unknown: ["Send a test email from Settings → Email (SMTP) and read the server's reply below.", "Check the server address, port, security and password with your mail team."],
  };
  const facts = [];
  if (cfg.host) facts.push({ label: "Server", value: _txt(cfg.host) });
  if (port) facts.push({ label: "Port", value: String(port) });
  if (sec) facts.push({ label: "Security", value: SMTP_SECURITY_WORDS[sec] || _txt(sec) });
  if (cfg.username !== undefined) facts.push({ label: "Username", value: cfg.username ? "set" : "none" });
  if (cfg.sender) facts.push({ label: "Sender", value: _txt(cfg.sender) });
  if (code) facts.push({ label: "Error code", value: code });
  if (rc) facts.push({ label: "Server reply code", value: String(rc) });
  if (msg && k !== "mail_off") facts.push({ label: "Server said", value: msg });
  return { topic: "email", code: k, problem: P[k], steps: S[k], facts };
}

/**
 * Classify a Checkmarx One key failure. `r` is `{status}` for an answer from the
 * identity server, or `{error}` (a code such as ENOTFOUND, ETIMEDOUT) when it
 * gave none, or `{invalid:true}` for a key that does not decode; `cfg` the
 * decoded key (`iamUrl`, `tenant`), never the key itself.
 */
function explainCxOneError(r = {}, cfg = {}) {
  const status = Number(r.status) || null;
  const err = _txt(r.error).toUpperCase();
  let k = "unknown";
  if (r.invalid) k = "invalid_key";
  else if (status === 400 || status === 401) k = "key_refused";
  else if (status === 403) k = "forbidden";
  else if (status === 404) k = "tenant_not_found";
  else if (status === 429 || (status && status >= 500)) k = "service_busy";
  else if (/ENOTFOUND|EAI_AGAIN/.test(err)) k = "dns";
  else if (/TIMEOUT|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ABORT/.test(err)) k = "unreachable";
  else if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(err)) k = "tls_certificate";
  const P = {
    invalid_key: "This is not a Checkmarx One API key.",
    key_refused: "Checkmarx One refused the API key: it may have expired, been revoked or been copied incompletely.",
    forbidden: "Checkmarx One recognised the key but refused it access.",
    tenant_not_found: "Checkmarx One does not know the tenant named in the key.",
    service_busy: "Checkmarx One is busy or down right now. Nothing is wrong with your settings.",
    dns: "This server could not find Checkmarx One's address.",
    unreachable: "This server could not reach Checkmarx One.",
    tls_certificate: "Checkmarx One's certificate could not be trusted from this server.",
    unknown: "The check of the Checkmarx One key did not succeed.",
  };
  const S = {
    invalid_key: ["Copy the whole key again from Checkmarx One (Settings → Identity and Access Management → API Keys) and paste it in one piece."],
    key_refused: ["Create a new API key in Checkmarx One and paste it here.", "Check that the key's user is still active in your tenant."],
    forbidden: ["Give the key's user the roles needed to manage users and groups in your tenant (ask your Checkmarx One administrator)."],
    tenant_not_found: ["Create the key in the tenant you sign in to, then paste it here."],
    service_busy: ["Wait a few minutes and check again; the platform keeps trying."],
    dns: ["Ask your network team whether this server can look up outside addresses (DNS)."],
    unreachable: ["Ask your network team to allow outgoing HTTPS (port 443) from this server to your Checkmarx One region's address (shown below)."],
    tls_certificate: ["If your company inspects traffic, ask your network team to let this server reach Checkmarx One directly."],
    unknown: ["Check again in a few minutes. If it keeps failing, create a new API key in Checkmarx One and paste it here."],
  };
  const facts = [];
  if (cfg.iamUrl) { try { facts.push({ label: "Sign-in server", value: new URL(cfg.iamUrl).hostname }); } catch (e) { swallowed("troubleshoot:iam-host", e); } }
  if (cfg.tenant) facts.push({ label: "Tenant", value: _txt(cfg.tenant) });
  if (status) facts.push({ label: "Answer", value: `HTTP ${status}` });
  if (err) facts.push({ label: "Error code", value: err });
  return { topic: "cxone", code: k, problem: P[k], steps: S[k], facts };
}

module.exports = { explainSmtpError, explainCxOneError, SMTP_SECURITY_WORDS };
