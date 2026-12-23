// @ts-check
//
// THE SIZE BUDGET (operator ruling, 14 Nov 2026, #357). The stylesheet, the
// app's page and the production script may each grow at most 5% past their size
// at the ruling, measured as a browser receives them: minified, then compressed
// with gzip and with brotli exactly as server.js sends them (_assetEntry: gzip
// level 6, brotli quality 5), so a comment costs nothing. A change that goes
// over raises the figure HERE, in the same change, so growth is a visible
// decision rather than an accident.
//
//   stylesheet  GET /styles.css (the server's _minifyCss output), the response
//               bytes themselves, per encoding;
//   page        GET / (the app's page as served: asset hashes, platform name
//               and look filled in, at the default settings), likewise;
//   script      /js/core/main.js as production serves it: the esbuild bundle
//               built with server.js's own options, compressed with
//               server.js's own _assetEntry (both read from server.js, so the
//               measure follows any change to them). A test server runs with
//               MINIFY_JS off and serves the raw modules, so the bundle is
//               built here; the stylesheet arm proves the borrowed compressor
//               is byte for byte the server's.
const { test, expect } = require("./isolated-test");
const fs = require("fs");
const path = require("path");
const http = require("http");
const { BASE } = require("./helpers");

const ROOT = path.join(__dirname, "..");

// Bytes on the wire at the ruling (the 9.1.1 tree, 14 Nov 2026), and the
// ceilings: +5%, rounded up. A change that needs more raises the figure here
// and says why in its commit. Raised: script brotli 303226 -> 303363 (9.2.16,
// +137 B: the read-only challenge editor's toolbar and its reasons); script gzip
// 347865 -> 348400 and brotli 303363 -> 304600 (9.2.17: about +1.4 KB gzip and
// +1.3 KB brotli on the bundle, plus a few bytes of rounding headroom: a pasted
// colour mapped to its nearest name, the signed-in header's first-paint hint, the
// template editor's library door and refusal note, the bulk wizard's kept filter,
// the retention card's picture count); then gzip 348400 -> 348460 and brotli
// 304600 -> 304700 (9.2.18: the import summary's dropped-photo-link line); then
// gzip 348460 -> 348880 and brotli 304700 -> 305040 (the New event page's one
// card per type: its recommended setup, Start blank and the built-in's menu);
// then gzip 348880 -> 350700 and brotli 305040 -> 306560 (the regrouped Settings
// menu, merged beside the New event page: the grouped section list with its link
// items, and the Updates, Backups & health and About cards with their loaders);
// then gzip 350700 -> 350960 and brotli 306560 -> 306820 (event-owned questions: the
// library/workspace/picker row filters in ui/task-search.js and the bulk toast's
// "belonging to another event" skip line); then gzip 350960 -> 353400 and
// brotli 306820 -> 308900 (the mail server card in Settings → Email (SMTP): its
// facts with their sources, its form, test, save and remove; about +2.4 KB gzip
// and +2.2 KB brotli on the bundle); then gzip 353400 -> 354600 and brotli
// 308900 -> 310100 (Settings regrouped: the CxOne API audit table with its
// pager, About & health from the route, the newest release notes inline, the
// version at the sidebar's foot; the link items removed; about +1.2 KB each);
// then gzip 354600 -> 354900 and brotli 310100 -> 310400 (the mail server
// card's one test send, the Outbound email card folded into it); then gzip
// 354900 -> 356880 and brotli 310400 -> 312000 (Program grades: measured +1938 B
// gzip and +1550 B brotli on its own branch, the learner's grade card and Try
// again, the organisers' Grades list, the designer's grade bands, plus rounding);
// then gzip 356880 -> 357920 and brotli 312000 -> 312940 (the first-open solve
// clock: measured +1031 B gzip and +935 B brotli on its own branch, the event
// form's "Start each participant's clock" choice, the template editor's select,
// its help tip and the challenge list's clock note); then script gzip 357920 ->
// 359960 and brotli 312940 -> 315200, page gzip 33262 -> 33907 and brotli
// 31062 -> 31536 (stage B, measured as the delta over its base: the Question
// bank's topics module and dialog, the editor's Topic and sharing row, Save to
// bank, the page's Topic filter and sharing markup); then, on the integration of
// the settings-smtp, program-grades, first-touch-timer, stage-b and declutter
// branches (27 Nov 2026), every figure RE-MEASURED with this spec's own procedure
// on the merged tree rather than summed from the branches' deltas (which double
// counted shared markup and missed the merge's own changes): stylesheet gzip
// 56241 -> 57673 and brotli 52368 -> 53783, page gzip 33907 -> 35569 and brotli
// 31536 -> 33165, script gzip 359960 -> 375387 and brotli 315200 -> 328925
// (the declutter screens, the template editor's Topic filter, the account doors
// on Roles & permissions and the dialog toast placement included); then script
// gzip 375387 -> 377499 and brotli 328925 -> 330759 (an event's invitations
// list, 10 Dec 2026, measured as the delta over its base with this spec's own
// procedure: the module features/event-invitations.js and its card); then
// gzip 377499 -> 379325 and brotli 330759 -> 332271 (the Issued list's bulk
// certificate re-send, owner decision 10 Dec 2026: measured +1826 B gzip and
// +1512 B brotli over its base, the row boxes, selection bar, "Re-send to
// everyone not yet emailed", its confirmation, summary toast and help tip); then
// gzip 379325 -> 382240 and brotli 332271 -> 334950 (templates that keep
// sessions, owner decision 10 Dec 2026: measured +2843 B gzip and +2615 B
// brotli over its base, the template editor's Sessions section and "Asked in"
// boxes, the event form adopting a template's spawned sessions, the save and
// clone messages; plus rounding); then gzip 382240 -> 384117 and brotli
// 334950 -> 336763 (the template cleanup, owner's brief 11 Dec 2026: measured
// +1877 B gzip and +1813 B brotli over its base, the create form's Questions
// section with its suggested bank questions and Swap, the next-08:30 start and
// the simpler type cards); then gzip 384117 -> 385769 and brotli 336763 ->
// 338300 (Settings → Update & recovery, owner's approval 12 Dec 2026: measured
// +1652 B gzip and +1537 B brotli over its base, the section's loader, Restart
// with its wait for the server to come back, and the troubleshooting report).
// The page: gzip 35569 -> 35679 and brotli 33165 -> 33273 (the same release:
// measured +110 B gzip and +108 B brotli, the section's markup).
// Then Get help (support cases and enhancements, the owner's 9.8 plan): the
// script gzip 385769 -> 391097 and brotli 338300 -> 342891 (measured +5328 B
// gzip and +4591 B brotli over its base: the requester's dialog with its list,
// new-request form and conversation, the Support queue and its request dialog,
// Settings → Get help, the email deep link); the page gzip 35679 -> 36210 and
// brotli 33273 -> 33793 (measured +531 B gzip and +520 B brotli: the Support
// pane, its sidebar item and the Settings section).
// Then connection safety (the owner's 9.9 plan): the script gzip 391097 ->
// 393900 and brotli 342891 -> 345435 (measured +2803 B gzip and +2544 B brotli
// over its base: the header's connection chips and their dialog, the one-time
// rollback notice, the "How to fix it" box, Settings' Check now and its check
// after a save); the page gzip 36210 -> 36323 and brotli 33793 -> 33895
// (measured +113 B gzip and +102 B brotli: the chips' mount in the header).
// Then in-app backups (the owner's 9.10 plan): the script gzip 393900 -> 398590
// and brotli 345435 -> 349535 (measured +4690 B gzip and +4100 B brotli over its
// base: the Settings → Backups card, its key, list and restore, and the header's
// backup banner); the page gzip 36323 -> 36526 and brotli 33895 -> 34061
// (measured +203 B gzip and +166 B brotli: the Backups section and the banner's mount).
const AT_RULING = {
  stylesheet: { gzip: 57673, br: 53783 },
  page: { gzip: 36526, br: 34061 },
  script: { gzip: 398590, br: 349535 },
};
const BUDGET = Object.fromEntries(Object.entries(AT_RULING).map(([k, v]) =>
  [k, { gzip: Math.ceil(v.gzip * 1.05), br: Math.ceil(v.br * 1.05) }]));

/** The response body's bytes as sent (no decompression), and its Content-Encoding. */
function wire(urlPath, encoding) {
  const u = new URL(urlPath, BASE);
  return new Promise((resolve, reject) => {
    const req = http.get({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, headers: { "accept-encoding": encoding } }, (res) => {
      const parts = [];
      res.on("data", (d) => parts.push(d));
      res.on("end", () => resolve({ status: res.statusCode, encoding: res.headers["content-encoding"] || "identity", bytes: Buffer.concat(parts) }));
      res.on("error", reject);
    });
    req.on("error", reject);
  });
}

/** server.js's own _assetEntry (the encode-and-compress-once function), with stubs for its globals. */
function serverCompressor() {
  const src = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
  const at = src.indexOf("function _assetEntry(key, body) {");
  expect(at, "anti-vacuity: _assetEntry is found in server.js").toBeGreaterThan(-1);
  const fn = src.slice(at, src.indexOf("\n}\n", at) + 2);
  const make = new Function("app", "_assetEntries", "_ASSET_ENTRIES_MAX", "require", `${fn}\nreturn _assetEntry;`);
  const entry = make({ get: () => () => "etag" }, new Map(), 64, require);
  return (text) => { const e = entry(`k${Math.random()}`, text); return { raw: e.raw.length, gzip: e.gzip.length, br: e.br.length }; };
}

/** The production bundle, built with the options server.js passes esbuild. */
function productionBundle() {
  const src = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
  const m = /const bundled = _esbuild\.buildSync\((\{[^{}]*\})\)\.outputFiles\[0\]\.text;/.exec(src);
  expect(m, "anti-vacuity: server.js's bundle build is found").toBeTruthy();
  const opts = new Function("full", `return (${m[1]});`)(path.join(ROOT, "public", "js", "core", "main.js"));
  expect(opts.bundle && opts.minify, "PRECONDITION: production bundles and minifies").toBe(true);
  return require("esbuild").buildSync({ ...opts, logLevel: "silent" }).outputFiles[0].text;
}

function report(name, got) {
  const b = BUDGET[name], r = AT_RULING[name];
  return `${name}: gzip ${got.gzip} B (at the ruling ${r.gzip}, ceiling ${b.gzip}), brotli ${got.br} B (at the ruling ${r.br}, ceiling ${b.br})`;
}

test.describe("size budget: today's size + 5%, as the browser receives it", () => {
  test("the stylesheet", async () => {
    const got = {};
    for (const enc of ["gzip", "br"]) {
      const r = await wire("/styles.css", enc);
      expect(r.status).toBe(200);
      expect(r.encoding, `PRECONDITION: the stylesheet is sent ${enc}-encoded`).toBe(enc);
      got[enc] = r.bytes.length;
    }
    const plain = await wire("/styles.css", "identity");
    expect(plain.bytes.length, "anti-vacuity: the real stylesheet (minified)").toBeGreaterThan(100_000);
    // The borrowed compressor is the server's, byte for byte (the script arm uses it).
    const mine = serverCompressor()(plain.bytes.toString("utf8"));
    expect([mine.gzip, mine.br], "server.js's _assetEntry, run here, gives the bytes the server sent").toEqual([got.gzip, got.br]);
    expect(got.gzip, report("stylesheet", got)).toBeLessThanOrEqual(BUDGET.stylesheet.gzip);
    expect(got.br, report("stylesheet", got)).toBeLessThanOrEqual(BUDGET.stylesheet.br);
  });

  test("the app's page", async () => {
    const got = {};
    for (const enc of ["gzip", "br"]) {
      const r = await wire("/", enc);
      expect(r.status).toBe(200);
      expect(r.encoding, `PRECONDITION: the page is sent ${enc}-encoded`).toBe(enc);
      got[enc] = r.bytes.length;
    }
    const plain = (await wire("/", "identity")).bytes.toString("utf8");
    expect(plain, "anti-vacuity: the app's page, its placeholders filled").toContain('id="app-header"');
    expect(plain).not.toContain("{{platformName}}");
    expect(got.gzip, report("page", got)).toBeLessThanOrEqual(BUDGET.page.gzip);
    expect(got.br, report("page", got)).toBeLessThanOrEqual(BUDGET.page.br);
  });

  test("the production script", () => {
    const bundle = productionBundle();
    expect(bundle.length, "anti-vacuity: the whole app, bundled").toBeGreaterThan(500_000);
    const got = serverCompressor()(bundle);
    expect(got.gzip, report("script", got)).toBeLessThanOrEqual(BUDGET.script.gzip);
    expect(got.br, report("script", got)).toBeLessThanOrEqual(BUDGET.script.br);
  });
});
