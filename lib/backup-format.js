"use strict";

// THE IN-APP BACKUP FILE (`.habk`): format, encryption and verification.
// Pure: fs, crypto, zlib and stream only (no db, no config), so the boot-time
// restore (lib/restore-apply.js, run before db.js opens the database) and the
// tests can use it.
//
// Layout:
//   line 1   MAGIC ("HACKARENA-BACKUP")
//   line 2   the header, one JSON object (at most HEADER_MAX bytes): format,
//            created_at, app_version, encrypted, and when encrypted the key
//            derivation (scrypt N, r, p and salt), the AES-256-GCM iv, the kind
//            of key (`server_key` or `passphrase`) and `check`, an HMAC of a fixed
//            label under the derived key, so a wrong key is named at once rather
//            than after decrypting the whole file.
//   the rest the body. Encrypted: AES-256-GCM ciphertext of the gzip stream with
//            the header bytes as additional data (a header edited to say
//            "not encrypted", or to point at another salt, fails the tag), its
//            16-byte tag last. Plain: the gzip stream itself.
// Inside the gzip, one frame per file: `F <json {n,s}>\n` then s raw bytes; then
// one trailer `E <json {files:[{n,s,h}], set}>\n`, where h is each file's
// SHA-256 and `set` the SHA-256 of every "n:s:h\n" in order. A reader recomputes
// every hash; any difference, a frame out of place, a name that is not one a
// backup may hold, or (encrypted) a failed tag refuses the whole file.
//
// The key: the server's own (8 groups of 4 characters of the human-code
// alphabet, 160 bits), or BACKUP_PASSPHRASE. scrypt makes each guess cost.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const zlib = require("zlib");
const { pipeline } = require("stream/promises");
const { Writable, PassThrough } = require("stream");
const { once } = require("events");
const { normaliseHumanCode, generateHumanCode, formatHumanCode } = require("./human-code");

const MAGIC = "HACKARENA-BACKUP";
const FORMAT = 1;
const HEADER_MAX = 4096;
const TAG_BYTES = 16;
const KEY_CHARS = 32;               // 8 groups of 4
const SCRYPT = Object.freeze({ N: 32768, r: 8, p: 1 });
const PASSPHRASE_MIN = 16;
const CHECK_LABEL = "hackarena-backup-key-check";

// What a backup may hold, and nothing else. A name in a file is never trusted as
// a path: only these shapes are written out, each under the folder it names.
const TOP_FILES = Object.freeze(["hackathon.db", ".grading-secret", ".unsubscribe-secret"]);
const ATTACHMENT_RE = /^attachments\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
function allowedName(n) {
  return typeof n === "string" && (TOP_FILES.includes(n) || (ATTACHMENT_RE.test(n) && !n.includes("..")));
}

// At least this much stays free on the disk a backup is unpacked to.
const ROOM_FLOOR = 1024 * 1024 * 1024;
function _freeBytes(dir) {
  try { const st = fs.statfsSync(dir); return st.bavail * st.bsize; } catch { return null; }
}

class BackupError extends Error {
  constructor(code, message) { super(message); this.code = code; this.name = "BackupError"; }
}

/** A new server key, printed in groups: `K7QM-2HXD-…`. */
function newServerKey() { return formatHumanCode(generateHumanCode(crypto.randomBytes, KEY_CHARS)); }

/** The key text as the derivation reads it: a server key normalised, a passphrase NFC. */
function _keyMaterial(key) {
  if (!key || typeof key.text !== "string") throw new BackupError("backup_key_missing", "No backup key was given.");
  if (key.kind === "server_key") {
    const k = normaliseHumanCode(key.text);
    if (k.length !== KEY_CHARS) throw new BackupError("backup_key_malformed", "A backup key is 32 letters and digits, in 8 groups of 4.");
    return k;
  }
  if (key.kind === "passphrase") {
    const p = key.text.normalize("NFC");
    if (p.length < PASSPHRASE_MIN) throw new BackupError("backup_passphrase_short", `A backup passphrase is at least ${PASSPHRASE_MIN} characters.`);
    return p;
  }
  throw new BackupError("backup_key_missing", "No backup key was given.");
}

function _derive(key, salt, kdf = SCRYPT) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(_keyMaterial(key), salt, 32, { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: 128 * kdf.N * kdf.r * 2 }, (e, k) => (e ? reject(e) : resolve(k)));
  });
}
const _check = (dk) => crypto.createHmac("sha256", dk).update(CHECK_LABEL).digest("hex").slice(0, 32);

/** Frames each file into the gzip input, hashing as it goes. */
async function* _frames(files, onFile) {
  const list = [];
  const set = crypto.createHash("sha256");
  for (const f of files) {
    if (!allowedName(f.name)) throw new BackupError("backup_name_refused", `A backup cannot hold ${f.name}.`);
    let fd;
    try { fd = await fs.promises.open(f.path, "r"); }
    catch (e) { if (e.code === "ENOENT" && f.optional) continue; throw e; }
    try {
      const size = (await fd.stat()).size;
      yield Buffer.from(`F ${JSON.stringify({ n: f.name, s: size })}\n`);
      const h = crypto.createHash("sha256");
      const buf = Buffer.allocUnsafe(1 << 20);
      let left = size;
      while (left > 0) {
        const { bytesRead } = await fd.read(buf, 0, Math.min(buf.length, left), null);
        if (bytesRead === 0) throw new BackupError("backup_file_changed", `${f.name} shrank while it was being copied.`);
        const chunk = Buffer.from(buf.subarray(0, bytesRead));
        h.update(chunk);
        left -= bytesRead;
        yield chunk;
      }
      const hex = h.digest("hex");
      list.push({ n: f.name, s: size, h: hex });
      set.update(`${f.name}:${size}:${hex}\n`);
      if (onFile) onFile(f.name, size);
    } finally { await fd.close(); }
  }
  yield Buffer.from(`E ${JSON.stringify({ files: list, set: set.digest("hex") })}\n`);
}

/**
 * Write a backup of `files` ([{name, path, optional}]) to `out`. `key` is
 * {kind, text} or null for a plain backup. Written to `out + ".part"` and
 * renamed when complete, so a cut backup never looks like one.
 * Returns {bytes, files, encrypted}.
 */
async function writeBackup({ files, out, key, meta = {}, signal, onFile, beforeCommit }) {
  const encrypted = !!key;
  const header = { format: FORMAT, created_at: new Date().toISOString(), app_version: meta.app_version || null, encrypted };
  let cipher = null;
  if (encrypted) {
    const salt = crypto.randomBytes(16);
    const iv = crypto.randomBytes(12);
    const dk = await _derive(key, salt);
    Object.assign(header, { kdf: "scrypt", N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, salt: salt.toString("base64"), iv: iv.toString("base64"), key_kind: key.kind, check: _check(dk) });
    cipher = crypto.createCipheriv("aes-256-gcm", dk, iv);
  }
  const headerLine = JSON.stringify(header);
  cipher?.setAAD(Buffer.from(headerLine));
  const part = `${out}.part`;
  const sink = fs.createWriteStream(part, { mode: 0o600, flags: "wx" });
  let count = 0;
  try {
    sink.write(`${MAGIC}\n${headerLine}\n`);
    const stages = [_iterStream(_frames(files, (n, s) => { count++; if (onFile) onFile(n, s); }), signal), zlib.createGzip({ level: 6 })];
    if (cipher) stages.push(cipher);
    await pipeline(...stages, sink, { end: false });
    if (cipher) await new Promise((res, rej) => sink.write(cipher.getAuthTag(), (e) => (e ? rej(e) : res())));
    await new Promise((res, rej) => { sink.end((e) => (e ? rej(e) : res())); });
    const fd = await fs.promises.open(part, "r"); try { await fd.sync(); } finally { await fd.close(); }
    if (typeof beforeCommit === "function") beforeCommit();   // throws to keep nothing
    fs.renameSync(part, out);
    return { bytes: (await fs.promises.stat(out)).size, files: count, encrypted };
  } catch (e) {
    sink.destroy();
    await fs.promises.rm(part, { force: true });
    throw e;
  }
}

function _iterStream(gen, signal) {
  const s = new PassThrough();
  (async () => {
    try {
      for await (const chunk of gen) {
        if (signal?.aborted) throw new BackupError("backup_cancelled", "The backup was stopped.");
        if (!s.write(chunk)) await new Promise((r) => s.once("drain", r));
      }
      s.end();
    } catch (e) { s.destroy(e); }
  })();
  return s;
}

/** The header of a backup file, or a BackupError. Reads only its first bytes. */
async function readHeader(file) {
  const fd = await fs.promises.open(file, "r");
  try {
    const buf = Buffer.alloc(MAGIC.length + 2 + HEADER_MAX);
    const { bytesRead } = await fd.read(buf, 0, buf.length, 0);
    const text = buf.subarray(0, bytesRead);
    const nl1 = text.indexOf(10);
    if (nl1 !== MAGIC.length || text.subarray(0, nl1).toString() !== MAGIC) throw new BackupError("backup_not_a_backup", "This file is not a backup made by this platform.");
    const nl2 = text.indexOf(10, nl1 + 1);
    if (nl2 < 0) throw new BackupError("backup_damaged", "This backup's header is damaged.");
    const headerLine = text.subarray(nl1 + 1, nl2).toString();
    let header;
    try { header = JSON.parse(headerLine); } catch { throw new BackupError("backup_damaged", "This backup's header is damaged."); }
    if (!header || typeof header !== "object" || header.format !== FORMAT) throw new BackupError("backup_format_unknown", "This backup was made by a version of the platform that this one cannot read.");
    if (typeof header.encrypted !== "boolean") throw new BackupError("backup_damaged", "This backup's header is damaged.");
    if (header.encrypted) {
      const ok = header.kdf === "scrypt" && [header.N, header.r, header.p].every(Number.isSafeInteger)
        && header.N >= 16384 && header.N <= 1048576 && header.r >= 1 && header.r <= 16 && header.p >= 1 && header.p <= 4
        && typeof header.salt === "string" && typeof header.iv === "string" && typeof header.check === "string"
        && ["server_key", "passphrase"].includes(header.key_kind);
      if (!ok) throw new BackupError("backup_damaged", "This backup's header is damaged.");
    }
    return { header, headerLine, bodyStart: nl2 + 1, size: (await fd.stat()).size };
  } finally { await fd.close(); }
}

/**
 * Check a backup end to end and write its files under `destDir` (which must be
 * empty or absent). Nothing written there is trusted until this resolves: a
 * caller treats the folder as staged only after it does. `key` ({kind, text})
 * is needed for an encrypted backup. Resolves {header, files: [{n,s,h}]}.
 */
async function verifyAndExtract(file, key, destDir) {
  const { header, headerLine, bodyStart, size } = await readHeader(file);
  let decipher = null, bodyEnd = size;
  if (header.encrypted) {
    if (!key) throw new BackupError("backup_key_required", "This backup is encrypted: give the key or passphrase it was made with.");
    if (key.kind !== header.key_kind) {
      throw new BackupError("backup_key_kind", header.key_kind === "passphrase"
        ? "This backup was made with a passphrase (BACKUP_PASSPHRASE), not a server key."
        : "This backup was made with a server's backup key, not a passphrase.");
    }
    const dk = await _derive(key, Buffer.from(header.salt, "base64"), header);
    const a = Buffer.from(_check(dk)), b = Buffer.from(String(header.check));
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new BackupError("backup_key_wrong", "That key does not open this backup. Use the key of the server that made it.");
    if (size - bodyStart < TAG_BYTES) throw new BackupError("backup_damaged", "This backup is damaged or incomplete.");
    bodyEnd = size - TAG_BYTES;
    const fd = await fs.promises.open(file, "r");
    const tag = Buffer.alloc(TAG_BYTES);
    try { await fd.read(tag, 0, TAG_BYTES, bodyEnd); } finally { await fd.close(); }
    decipher = crypto.createDecipheriv("aes-256-gcm", dk, Buffer.from(header.iv, "base64"));
    decipher.setAAD(Buffer.from(headerLine));
    decipher.setAuthTag(tag);
  }
  await fs.promises.mkdir(destDir, { recursive: true, mode: 0o700 });
  if ((await fs.promises.readdir(destDir)).length) throw new BackupError("backup_stage_busy", "A restore is already being checked.");
  const parser = new _FrameParser(destDir);
  const stages = [fs.createReadStream(file, { start: bodyStart, end: bodyEnd - 1 })];
  if (decipher) stages.push(decipher);
  stages.push(zlib.createGunzip(), parser);
  try { await pipeline(...stages); }
  catch (e) {
    if (e instanceof BackupError) throw e;
    if (decipher && /auth/i.test(String(e.message))) throw new BackupError("backup_damaged", "This backup has been changed or damaged since it was made.");
    throw new BackupError("backup_damaged", "This backup is damaged or incomplete.");
  }
  if (!parser.done) throw new BackupError("backup_damaged", "This backup is damaged or incomplete.");
  if (!parser.files.some((f) => f.n === "hackathon.db")) throw new BackupError("backup_no_database", "This backup holds no database.");
  return { header, files: parser.files };
}

// Reads the frames, writing each file out and checking it against the trailer.
class _FrameParser extends Writable {
  constructor(dir) {
    super();
    this.dir = dir; this.buf = Buffer.alloc(0); this.cur = null; this.files = []; this.seen = new Set();
    this.set = crypto.createHash("sha256"); this.done = false; this.total = 0;
  }
  _write(chunk, _enc, cb) { this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk; this._pump().then(() => cb(), cb); }
  async _pump() {
    for (;;) {
      if (this.done) { if (this.buf.length) throw new BackupError("backup_damaged", "This backup has data after its end."); return; }
      if (this.cur) {
        if (!this.buf.length) return;
        const take = Math.min(this.cur.left, this.buf.length);
        const part = this.buf.subarray(0, take);
        this.buf = this.buf.subarray(take);
        this.cur.h.update(part);
        this.cur.left -= take;
        if (!this.cur.ws.write(part)) await once(this.cur.ws, "drain");
        if (this.cur.left === 0) await this._close();
        continue;
      }
      const nl = this.buf.indexOf(10);
      if (nl < 0) { if (this.buf.length > 1 << 20) throw new BackupError("backup_damaged", "This backup is damaged."); return; }
      const line = this.buf.subarray(0, nl).toString();
      this.buf = this.buf.subarray(nl + 1);
      let obj;
      try { obj = JSON.parse(line.slice(2)); } catch { throw new BackupError("backup_damaged", "This backup is damaged."); }
      if (line.startsWith("F ")) {
        if (!obj || !allowedName(obj.n) || !Number.isSafeInteger(obj.s) || obj.s < 0 || this.seen.has(obj.n)) throw new BackupError("backup_damaged", "This backup holds a file it may not.");
        this.seen.add(obj.n);
        // A file says its size before its bytes: refuse one the disk cannot take
        // with ROOM_FLOOR to spare (a backup that expands past its own size would
        // otherwise fill the data volume the database lives on).
        if (_freeBytes(this.dir) !== null && _freeBytes(this.dir) - obj.s < ROOM_FLOOR) {
          throw new BackupError("backup_no_room", "There is not enough free disk space to check this backup.");
        }
        const target = path.join(this.dir, ...obj.n.split("/"));
        await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        this.cur = { n: obj.n, s: obj.s, left: obj.s, h: crypto.createHash("sha256"), ws: fs.createWriteStream(target, { mode: 0o600, flags: "wx" }) };
        if (obj.s === 0) await this._close();
      } else if (line.startsWith("E ")) {
        const want = obj && Array.isArray(obj.files) ? obj.files : null;
        const same = want && want.length === this.files.length && want.every((f, i) => f && f.n === this.files[i].n && f.s === this.files[i].s && f.h === this.files[i].h);
        if (!same || obj.set !== this.set.digest("hex")) throw new BackupError("backup_damaged", "This backup has been changed or damaged since it was made.");
        this.done = true;
      } else throw new BackupError("backup_damaged", "This backup is damaged.");
    }
  }
  async _close() {
    const c = this.cur; this.cur = null;
    await new Promise((res, rej) => c.ws.end((e) => (e ? rej(e) : res())));
    const hex = c.h.digest("hex");
    this.files.push({ n: c.n, s: c.s, h: hex });
    this.set.update(`${c.n}:${c.s}:${hex}\n`);
  }
  _final(cb) { if (this.cur) cb(new BackupError("backup_damaged", "This backup is incomplete.")); else cb(); }
}

module.exports = {
  MAGIC, FORMAT, KEY_CHARS, PASSPHRASE_MIN, TOP_FILES, SCRYPT,
  BackupError, allowedName, newServerKey, writeBackup, readHeader, verifyAndExtract,
};
