// @ts-check
//
// WHAT THE SMTP HEALTH PROBE WRITES TO THE LOG (owner request, 11 Dec 2026).
//
// A save in Settings → Email (SMTP) swaps the relay and resets its health to
// "not checked" (null), then probes it. A success after "not checked" used to
// log nothing, so an operator reading the journal after a good save still saw
// the OLD relay's failure as the last word. lib/smtp-probe.js decides the line:
//   - the first result after "not checked" is always logged ("ok" / "failed");
//   - a failure → success is logged once ("recovered");
//   - a repeat of the same result logs nothing (the 5-minute probe stays quiet).
// The probe itself never runs under NODE_ENV=test, so this holds the decision
// by value and its wiring in lib/email.js by source.
const fs = require("fs");
const path = require("path");
const { test, expect } = require("./isolated-test");
const { stripJsComments } = require("./doc-registry");

test("the probe's log decision, for every previous state and result", () => {
  const { smtpProbeLogKind } = require("../lib/smtp-probe");
  const table = [
    [null, true, "ok"], [false, true, "recovered"], [true, true, null],
    [null, false, "failed"], [true, false, "failed"], [false, false, null],
  ];
  for (const [prev, ok, want] of table) {
    expect(smtpProbeLogKind(prev, ok), `previous ${prev}, probe ${ok ? "passed" : "failed"}`).toBe(want);
  }
});

test("lib/email.js logs both results through it, against the state before the probe", () => {
  const src = stripJsComments(fs.readFileSync(path.join(__dirname, "..", "lib", "email.js"), "utf8"));
  const a = src.indexOf("function _probeSmtp(");
  expect(a, "anti-vacuity: _probeSmtp was found").toBeGreaterThan(-1);
  const body = src.slice(a, src.indexOf("\n}\n", a));
  expect(body, "the success branch asks it").toMatch(/smtpProbeLogKind\(\s*_smtpHealthy\s*,\s*true\s*\)/);
  expect(body, "the failure branch asks it").toMatch(/smtpProbeLogKind\(\s*_smtpHealthy\s*,\s*false\s*\)\s*===\s*"failed"/);
  expect(body, "a first success is logged").toMatch(/kind\s*===\s*"ok"[\s\S]*?log\.info\(/);
  // Asked before the state moves, or every probe would compare with itself.
  const asks = body.indexOf("smtpProbeLogKind(_smtpHealthy, true)");
  const sets = body.indexOf("_smtpHealthy = true");
  expect(asks > -1 && sets > asks, "the success decision reads the state before it is set").toBe(true);
  // The relay save resets the state to "not checked", so its probe's result is logged.
  expect(src, "a relay save resets the health to null before probing").toMatch(/_smtpHealthy\s*=\s*null[\s\S]{0,400}_probeSmtp\(reason\)/);
});
