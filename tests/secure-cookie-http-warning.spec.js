// @ts-check
//
// A Secure session cookie with an http:// BASE_URL is warned about at boot.
//
// The release image sets NODE_ENV=production, which makes the session cookie
// Secure; a podman install answered with an http:// BASE_URL then booted
// cleanly and nobody could sign in (browsers never send a Secure cookie back
// over plain HTTP), with nothing in the journal saying why. The boot sanity
// block now WARNS whenever the cookie is Secure (NODE_ENV=production or trust
// proxy on) and BASE_URL is http:// — not fatal, as http://localhost still
// works — and, with the console mirror off as in production, writes the line
// to stderr too, since console output then reaches only app.jsonl.
//
// HOW THIS RUNS WITHOUT A NEW PORT (as tests/trust-proxy-true-warning.spec.js):
// the sanity block runs BEFORE the boot-time port check, so a child pointed at
// the worker's OWN port prints every warning and exits "already in use". It
// binds nothing and gets its own data and uploads directories.
const { test, expect } = require("./isolated-test");
const { BASE } = require("./helpers");
const { serverEnv } = require("./server-env");
const { spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const WARNING = "WARNING: BASE_URL is http:// but session cookies are Secure";

function bootOnce(extra) {
  const slot = parseInt(process.env.TEST_PARALLEL_INDEX || "0", 10);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "scw-"));
  try {
    const env = {
      ...serverEnv(slot),
      // The worker's own port, deliberately: the child must FAIL to bind it.
      PORT: new URL(BASE).port,
      DATA_DIR: path.join(tmp, "data"),
      UPLOADS_DIR: path.join(tmp, "uploads"),
      NODE_OPTIONS: "",
      ...extra,
    };
    for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
    const r = spawnSync(process.execPath, ["server.js"], {
      cwd: path.resolve(__dirname, ".."), env, encoding: "utf8", timeout: 90_000,
    });
    return { status: r.status, stderr: r.stderr || "", out: `${r.stdout || ""}${r.stderr || ""}` };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test.describe("Secure cookie with an http:// BASE_URL warns at boot", () => {
  test("NODE_ENV=production with http:// BASE_URL: the warning reaches STDERR with the console mirror off", async ({}, info) => {
    info.setTimeout(120_000);
    const r = bootOnce({ NODE_ENV: "production", BASE_URL: "http://203.0.113.7:3000", TRUST_PROXY: undefined, LOG_CONSOLE_MIRROR: "0" });
    // PRECONDITION: the child ran the whole sanity block and stopped at the
    // port check (a non-zero exit replays its error lines to stderr).
    expect(r.out, "the child reached the port check").toMatch(/already in use/i);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(WARNING);
    expect(r.stderr).toContain("(NODE_ENV=production)");
    expect(r.stderr).toContain("http://203.0.113.7:3000");
  });

  test("TRUST_PROXY on with http:// BASE_URL: the warning names the trust proxy", async ({}, info) => {
    info.setTimeout(120_000);
    const r = bootOnce({ BASE_URL: "http://tp.test", TRUST_PROXY: "1", LOG_CONSOLE_MIRROR: "1" });
    expect(r.out, "the child reached the port check").toMatch(/already in use/i);
    expect(r.out).toContain(WARNING);
    expect(r.out).toContain("(TRUST_PROXY is on)");
  });

  for (const [label, extra] of [
    ["production behind HTTPS (https BASE_URL, TRUST_PROXY=1)", { NODE_ENV: "production", BASE_URL: "https://tp.test", TRUST_PROXY: "1", LOG_CONSOLE_MIRROR: "0" }],
    ["plain-HTTP dev (http BASE_URL, no NODE_ENV=production, no trust proxy)", { BASE_URL: "http://localhost", TRUST_PROXY: undefined, LOG_CONSOLE_MIRROR: "1" }],
  ]) {
    test(`CONTROL: ${label} prints no such warning`, async ({}, info) => {
      info.setTimeout(120_000);
      const r = bootOnce(extra);
      expect(r.out, "the child reached the port check").toMatch(/already in use/i);
      expect(r.out).not.toContain(WARNING);
    });
  }
});
