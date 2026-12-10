// @ts-check
//
// THE BACKUPS FOLDER IS READ SPARINGLY (lib/backup-status.js, GET
// /api/admin/system-health). Locked here, in process (the module requires no
// database), with the filesystem calls counted:
//   • the newest backup is SIZED only when asked (`withSize`), and the route asks
//     only for a superadmin, who alone is shown the size (a source arm: the
//     request's tier is the one input);
//   • `backupStatusCached` keeps an answer 60 s per folder and kind while the
//     folder's mtime is unchanged: a second read lists nothing; a backup added
//     (the folder's mtime moves) or the minute passing reads it afresh;
//   • the route has its own limiter, after the admin guard.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { test, expect } = require("./isolated-test");

const BS = require("../lib/backup-status");

function plant(root, name, at, bytes) {
  const d = path.join(root, name);
  fs.mkdirSync(path.join(d, "attachments"), { recursive: true });
  fs.writeFileSync(path.join(d, "hackathon.db"), Buffer.alloc(bytes, 1));
  fs.writeFileSync(path.join(d, "attachments", "a.zip"), Buffer.alloc(10, 2));
  fs.writeFileSync(path.join(d, "BACKUP_COMPLETE"), "");
  const t = new Date(at);
  fs.utimesSync(path.join(d, "BACKUP_COMPLETE"), t, t);
}

/** Run `fn` counting fs.readdirSync calls (the module calls it through `fs`). */
function counted(fn) {
  const orig = fs.readdirSync;
  let n = 0;
  fs.readdirSync = function (...a) { n++; return orig.apply(this, a); };
  try { return { value: fn(), reads: n }; } finally { fs.readdirSync = orig; }
}

test("the newest backup is sized only when asked; the route asks only for a superadmin", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bk-cache-"));
  try {
    plant(root, "b1", "2026-11-25T01:00:00Z", 2 * 1024 * 1024);
    const bare = counted(() => BS.backupStatus(root, { withSize: false }));
    expect(bare.reads, "only the folder itself is listed").toBe(1);
    expect(bare.value).toMatchObject({ visible: true, count: 1, newest_size_mib: null, newest_size_exact: null });
    // CONTROL: asked for the size, it walks the backup and answers it.
    const sized = counted(() => BS.backupStatus(root, { withSize: true }));
    expect(sized.reads, "the walk lists the backup's directories").toBeGreaterThan(1);
    expect(sized.value).toMatchObject({ newest_size_mib: 2, newest_size_exact: true });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
  // The route hands the tier, and only the tier, to the size walk.
  const src = fs.readFileSync(path.join(__dirname, "..", "routes", "admin-misc.js"), "utf8");
  expect(src).toMatch(/backupStatusCached\(undefined, \{ withSize: !!req\.session\.isSuperAdmin \}\)/);
  expect(src, "no uncached read of the folder").not.toMatch(/\bbackupStatus\(/);
  // The limiter sits after the admin guard.
  expect(src).toMatch(/app\.get\("\/api\/admin\/system-health", requireAdmin, systemHealthLimit,/);
});

test("an answer is kept a minute per folder and kind, and read afresh when a backup is added or the minute passes", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bk-cache-"));
  try {
    BS._resetBackupStatusCache();
    plant(root, "b1", "2026-11-25T01:00:00Z", 1024);
    const t0 = Date.now();
    const first = counted(() => BS.backupStatusCached(root, { withSize: false, now: t0 }));
    expect(first.reads, "PRECONDITION: the first read lists the folder").toBe(1);
    expect(first.value.count).toBe(1);
    const again = counted(() => BS.backupStatusCached(root, { withSize: false, now: t0 + 1000 }));
    expect(again.reads, "the second read inside the minute lists nothing").toBe(0);
    expect(again.value).toEqual(first.value);
    // Another kind (sized) is its own entry.
    const sized = counted(() => BS.backupStatusCached(root, { withSize: true, now: t0 + 1000 }));
    expect(sized.reads, "the sized answer is not the bare one").toBeGreaterThan(0);
    expect(sized.value.newest_size_mib).not.toBeNull();
    // A backup added moves the folder's mtime: seen at once.
    plant(root, "b2", "2026-11-26T01:00:00Z", 1024);
    fs.utimesSync(root, new Date(), new Date(Date.now() + 5000));   // a clear move whatever the clock's grain
    const added = counted(() => BS.backupStatusCached(root, { withSize: false, now: t0 + 2000 }));
    expect(added.reads, "a changed folder is listed again").toBe(1);
    expect(added.value.count).toBe(2);
    // The minute passing, nothing changed: read afresh.
    const late = counted(() => BS.backupStatusCached(root, { withSize: false, now: t0 + 2000 + BS.BACKUP_STATUS_TTL_MS }));
    expect(late.reads, "an answer a minute old is read again").toBe(1);
    expect(BS.BACKUP_STATUS_TTL_MS).toBe(60_000);
  } finally { fs.rmSync(root, { recursive: true, force: true }); BS._resetBackupStatusCache(); }
});
