"use strict";
// What one SMTP health probe writes to the log, decided from the state the
// probe found (`prev`: null = not checked yet, true = last probe answered,
// false = last probe failed) and its own result. Pure, so a spec can hold it:
// the probe itself never runs under NODE_ENV=test (lib/email.js).
//
//   * a failure is logged once, when the state was not already "failed";
//   * an answer after a failure is logged as "recovered";
//   * the FIRST answer after "not checked yet" (the boot probe, and the probe
//     a saved or removed relay starts) is logged as "OK" (owner request,
//     11 Dec 2026): a save resets the state to "not checked yet", so without
//     this line the journal's newest SMTP line stayed the boot failure of the
//     relay the save replaced;
//   * a steady-state answer writes nothing (one line per 5-minute probe would
//     drown the log).
function smtpProbeLogKind(prev, ok) {
  if (!ok) return prev === false ? null : "failed";
  if (prev === false) return "recovered";
  if (prev === null) return "ok";
  return null;
}

module.exports = { smtpProbeLogKind };
