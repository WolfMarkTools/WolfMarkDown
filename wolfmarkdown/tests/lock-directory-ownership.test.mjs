import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rmdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { lockFileFor, publishNewFile, withDestinationLock, writeExistingIfValid } from "../lib/publish.mjs";

// POSIX lock-directory contract. A usable scope is a real directory owned by
// the current user with mode 0700. Anything else fails with code
// ELOCKNAMESPACE, the message names that directory and tells the operator to
// remove it, and nothing is written into the directory or the destination.
// A lock created after the scope path has been checked must still be created
// in the directory inode that was opened, not in a directory swapped in under
// the same path. The Windows branch (no uid, shared wolfmarkdown-locks name)
// is not covered here.

const PRELOAD_SOURCE = fileURLToPath(new URL("./fixtures/lock-directory-swap-preload.c", import.meta.url));
const ORIGINAL = "# Original\n";
const UPDATED = "# Updated\n";

if (process.env.WOLF_LOCK_CHILD === "1") {
  await runChild();
  process.exit(0);
}

function attackerUid() {
  return Number(execFileSync("id", ["-u", "attacker"], { encoding: "utf8" }).trim());
}

function ensureAttacker() {
  try {
    execFileSync("id", ["attacker"], { stdio: "ignore" });
  } catch {
    execFileSync("sudo", ["-n", "useradd", "--create-home", "--shell", "/usr/sbin/nologin", "attacker"], {
      stdio: "pipe",
    });
  }
}

function asAttacker(args) {
  execFileSync("sudo", ["-n", "-u", "attacker", ...args], { stdio: "pipe" });
}

function sudo(args) {
  execFileSync("sudo", ["-n", ...args], { stdio: "pipe" });
}

async function stickyRoot() {
  // Parent must be owned by root, as /tmp is. The owner of a sticky directory
  // can still unlink other users' entries, so a directory we own would not
  // reproduce the squat.
  const root = await mkdtemp(join(tmpdir(), "wolfmarkdown-lockns-"));
  sudo(["chown", "root:root", root]);
  sudo(["chmod", "1777", root]);
  return root;
}

async function destinationIn(root) {
  const dir = join(root, "docs");
  await mkdir(dir, { mode: 0o755 });
  const target = join(dir, "notes.md");
  await writeFile(target, ORIGINAL);
  return { dir, target };
}

async function scopeFor(target) {
  return dirname(await lockFileFor(target));
}

function assertNamespaceRefusal(error, scope) {
  assert.equal(error?.code, "ELOCKNAMESPACE");
  assert.equal(typeof error?.message, "string");
  assert.ok(error.message.includes(scope), error.message);
  assert.match(error.message, /remove/i);
  assert.doesNotMatch(error.message, /Destination is locked by another WolfMarkDown operation/);
}

async function assertUntouched(dir, target) {
  assert.equal(await readFile(target, "utf8"), ORIGINAL);
  assert.deepEqual(await readdir(dir), ["notes.md"]);
}

async function publishInPlace(target) {
  return writeExistingIfValid(target, ORIGINAL, UPDATED, async () => ({ ok: true }), { timeoutMs: 0 });
}

async function publishReplace(target) {
  return publishNewFile(target, UPDATED, async () => ({ ok: true }), { replace: true, lockTimeoutMs: 0 });
}

async function withRoot(fn) {
  const previousTmp = process.env.TMPDIR;
  const previousUmask = process.umask(0o022);
  const root = await stickyRoot();
  process.env.TMPDIR = root;
  try {
    await fn(root);
  } finally {
    process.umask(previousUmask);
    if (previousTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmp;
    sudo(["rm", "-rf", root]);
  }
}

test("shared lock directory ownership", { concurrency: 1 }, async (t) => {
  ensureAttacker();
  const uid = attackerUid();

  await t.test("an unwritable lock directory owned by another user blocks locked publishes", async () => {
    await withRoot(async (root) => {
      const { dir, target } = await destinationIn(root);
      const scope = await scopeFor(target);
      asAttacker(["mkdir", "-m", "0700", scope]);
      await assert.rejects(rmdir(scope), (error) => {
        assert.equal(error.code, "EPERM");
        return true;
      });

      await assert.rejects(publishInPlace(target), (error) => {
        assertNamespaceRefusal(error, scope);
        return true;
      });
      await assert.rejects(publishReplace(target), (error) => {
        assertNamespaceRefusal(error, scope);
        return true;
      });
      let ran = false;
      await assert.rejects(
        withDestinationLock(target, async () => {
          ran = true;
        }, { timeoutMs: 0 }),
        (error) => {
          assertNamespaceRefusal(error, scope);
          return true;
        },
      );
      assert.equal(ran, false);
      await assertUntouched(dir, target);
      const info = await lstat(scope);
      assert.equal(info.uid, uid);
      assert.equal(info.mode & 0o777, 0o700);
      assert.equal(sudoOutput(["ls", "-A", scope]), "");
    });
  });

  await t.test("a writable lock directory owned by another user is not this user's namespace", async () => {
    await withRoot(async (root) => {
      const { dir, target } = await destinationIn(root);
      const scope = await scopeFor(target);
      asAttacker(["mkdir", "-m", "0777", scope]);

      await assert.rejects(publishInPlace(target), (error) => {
        assertNamespaceRefusal(error, scope);
        return true;
      });
      await assert.rejects(publishReplace(target), (error) => {
        assertNamespaceRefusal(error, scope);
        return true;
      });
      let ran = false;
      await assert.rejects(
        withDestinationLock(target, async () => {
          ran = true;
        }, { timeoutMs: 0 }),
        (error) => {
          assertNamespaceRefusal(error, scope);
          return true;
        },
      );
      assert.equal(ran, false);
      await assertUntouched(dir, target);
      const info = await lstat(scope);
      assert.equal(info.uid, uid);
      assert.equal(info.mode & 0o777, 0o777);
      assert.deepEqual(await readdir(scope), []);
    });
  });

  await t.test("a symlink is not a private lock directory even when its target is", async () => {
    await withRoot(async (root) => {
      const { dir, target } = await destinationIn(root);
      const scope = await scopeFor(target);
      const privateDir = join(root, "private-locks");
      await mkdir(privateDir, { mode: 0o700 });
      await symlink(privateDir, scope);

      await assert.rejects(publishInPlace(target), (error) => {
        assertNamespaceRefusal(error, scope);
        return true;
      });
      await assert.rejects(publishReplace(target), (error) => {
        assertNamespaceRefusal(error, scope);
        return true;
      });
      await assertUntouched(dir, target);
      assert.equal((await lstat(scope)).isSymbolicLink(), true);
      assert.deepEqual(await readdir(privateDir), []);
    });
  });

  await t.test("a lock directory owned by this user with mode other than 0700 is refused", async () => {
    await withRoot(async (root) => {
      const { dir, target } = await destinationIn(root);
      const scope = await scopeFor(target);
      await mkdir(scope);
      await chmod(scope, 0o755);

      await assert.rejects(publishInPlace(target), (error) => {
        assertNamespaceRefusal(error, scope);
        return true;
      });
      await assert.rejects(publishReplace(target), (error) => {
        assertNamespaceRefusal(error, scope);
        return true;
      });
      await assertUntouched(dir, target);
      const info = await lstat(scope);
      assert.equal(info.uid, process.getuid());
      assert.equal(info.mode & 0o777, 0o755);
      assert.deepEqual(await readdir(scope), []);
    });
  });

  await t.test("a non-directory at the lock directory path is left in place", async () => {
    await withRoot(async (root) => {
      const { dir, target } = await destinationIn(root);
      const scope = await scopeFor(target);
      await writeFile(scope, "not-a-directory\n");

      await assert.rejects(publishInPlace(target), (error) => {
        assertNamespaceRefusal(error, scope);
        return true;
      });
      await assert.rejects(publishReplace(target), (error) => {
        assertNamespaceRefusal(error, scope);
        return true;
      });
      await assertUntouched(dir, target);
      assert.equal(await readFile(scope, "utf8"), "not-a-directory\n");
    });
  });

  await t.test("the lock directory is created mode 0700 and owned by the current user", async () => {
    await withRoot(async (root) => {
      const { target } = await destinationIn(root);
      const scope = await scopeFor(target);
      const outcome = await publishInPlace(target);
      assert.equal(outcome.ok, true);
      assert.equal(await readFile(target, "utf8"), UPDATED);
      await assertPrivateScope(scope);
    });
    await withRoot(async (root) => {
      const { target } = await destinationIn(root);
      const scope = await scopeFor(target);
      const outcome = await publishReplace(target);
      assert.equal(outcome.ok, true);
      assert.equal(await readFile(target, "utf8"), UPDATED);
      await assertPrivateScope(scope);
    });
  });

  await t.test("a lock is created in the opened directory inode when that path is replaced", async () => {
    await withRoot(async (root) => {
      await assertLockStaysOnOpenedInode(root, "inplace");
    });
    await withRoot(async (root) => {
      await assertLockStaysOnOpenedInode(root, "replace");
    });
  });
});

async function assertPrivateScope(scope) {
  const info = await lstat(scope);
  assert.equal(info.isDirectory(), true);
  assert.equal(info.isSymbolicLink(), false);
  assert.equal(info.uid, process.getuid());
  assert.equal(info.mode & 0o777, 0o700);
}

function sudoOutput(args) {
  return execFileSync("sudo", ["-n", ...args], { encoding: "utf8" });
}

async function assertLockStaysOnOpenedInode(root, op) {
  const { dir, target } = await destinationIn(root);
  const scope = await scopeFor(target);
  const bad = join(root, "swapped-locks");
  const hold = join(root, "held-locks");
  const log = join(root, "lock-parents.log");
  await mkdir(scope, { mode: 0o700 });
  await chmod(scope, 0o700);
  await mkdir(bad, { mode: 0o700 });
  await chmod(bad, 0o700);
  const opened = await lstat(scope, { bigint: true });
  const expected = `${opened.dev}:${opened.ino}`;
  const so = join(root, "swap.so");
  execFileSync("gcc", ["-shared", "-fPIC", "-o", so, PRELOAD_SOURCE, "-ldl"], { stdio: "pipe" });

  const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
    env: {
      ...process.env,
      TMPDIR: root,
      WOLF_LOCK_CHILD: "1",
      WOLF_LOCK_OP: op,
      WOLF_LOCK_TARGET: target,
      WOLF_LOCK_SCOPE: scope,
      WOLF_LOCK_BAD: bad,
      WOLF_LOCK_HOLD: hold,
      WOLF_LOCK_LOG: log,
      LD_PRELOAD: so,
    },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(await readFile(target, "utf8"), UPDATED);
  assert.deepEqual((await readdir(dir)).filter((name) => name !== "notes.md"), []);
  const recorded = (await readFile(log, "utf8"))
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  assert.ok(recorded.length >= 1, "no lock directory was created");
  for (const line of recorded) assert.equal(line, expected);
  const badStillThere = await lstat(bad).then(
    () => true,
    () => false,
  );
  if (badStillThere) assert.deepEqual(await readdir(bad), []);
  const scopeEntries = await readdir(scope);
  assert.deepEqual(scopeEntries, []);
}

async function runChild() {
  const target = process.env.WOLF_LOCK_TARGET;
  if (process.env.WOLF_LOCK_OP === "replace") {
    const outcome = await publishReplace(target);
    if (!outcome.ok) throw new Error("replacement did not publish");
    return;
  }
  const outcome = await publishInPlace(target);
  if (!outcome.ok) throw new Error("in-place publish did not publish");
}
