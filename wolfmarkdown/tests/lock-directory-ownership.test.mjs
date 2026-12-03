import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { lockFileFor } from "../lib/publish.mjs";

// Publish locks must live in a namespace that only the publishing account can
// create or occupy, and every process of that account must resolve the same
// namespace whatever its TMPDIR, HOME or XDG_* variables say. The original
// denial of service (another account pre-creating the shared temp directory
// wolfmarkdown-locks-uid<uid>) must not stop legitimate publishing.
//
// Victim-side operations run as a disposable account through sudo, so the
// account-database home lookup is exercised for real. These tests need Linux,
// passwordless sudo, useradd and gcc; outside CI they are skipped when those
// are missing.

const SKILL_ROOT = fileURLToPath(new URL("..", import.meta.url));
const PRELOAD_SOURCE = fileURLToPath(new URL("./fixtures/lock-directory-swap-preload.c", import.meta.url));
const VICTIM = "wolfvictim";
const ATTACKER = "attacker";
const ORIGINAL = "# Original\n";
const UPDATED = "# Updated\n";

const CHILD_SOURCE = `
import { readdir, stat } from "node:fs/promises";
import { lockFileFor, publishNewFile, withDestinationLock, writeExistingIfValid } from "./lib/publish.mjs";

const { op, target, original, updated, delayMs = 0, timeoutMs = 0, inspect = [] } = JSON.parse(process.argv[2]);
const verify = async () => {
  if (delayMs) await new Promise((resolveSleep) => setTimeout(resolveSleep, delayMs));
  return { ok: true };
};
const exists = (path) => stat(path).then(() => true, () => false);
const entries = (path) => readdir(path).catch((error) => "unreadable:" + error.code);

let result;
try {
  if (op === "resolve") {
    result = { lockFile: await lockFileFor(target) };
  } else if (op === "inplace") {
    result = await writeExistingIfValid(target, original, updated, verify, { timeoutMs });
  } else if (op === "replace") {
    result = await publishNewFile(target, updated, verify, { replace: true, lockTimeoutMs: timeoutMs });
  } else if (op === "inspect") {
    result = await withDestinationLock(target, async () => ({
      lockHeld: await exists(await lockFileFor(target)),
      inspected: Object.fromEntries(await Promise.all(inspect.map(async (dir) => [dir, await entries(dir)]))),
    }));
  } else if (op === "hold") {
    result = await withDestinationLock(target, async () => {
      process.stdout.write("locked\\n");
      process.stdin.resume();
      await new Promise((resolveEnd) => process.stdin.on("end", resolveEnd));
      return { held: true };
    });
  } else {
    throw new Error("unknown op " + op);
  }
} catch (error) {
  result = { error: { code: error.code ?? null, message: error.message } };
}
process.stdout.write(JSON.stringify(result) + "\\n");
`;

function sudoAvailable() {
  if (process.platform !== "linux") return false;
  return spawnSync("sudo", ["-n", "true"], { stdio: "ignore" }).status === 0;
}

function sudo(args, options = {}) {
  return execFileSync("sudo", ["-n", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options });
}

function ensureUser(name, shell) {
  if (spawnSync("id", [name], { stdio: "ignore" }).status === 0) return;
  sudo(["useradd", "--create-home", "--shell", shell, name]);
}

function passwdHome(name) {
  return execFileSync("getent", ["passwd", name], { encoding: "utf8" }).trim().split(":")[5];
}

function uidOf(name) {
  return Number(execFileSync("id", ["-u", name], { encoding: "utf8" }).trim());
}

function statAs(path) {
  const [mode, uid, kind, inode] = sudo(["stat", "-c", "%a %u %F %d:%i", path]).trim().split(" ");
  return { mode, uid: Number(uid), kind, inode };
}

function pathExists(path) {
  return spawnSync("sudo", ["-n", "test", "-e", path], { stdio: "ignore" }).status === 0
    || spawnSync("sudo", ["-n", "test", "-L", path], { stdio: "ignore" }).status === 0;
}

function listAs(path) {
  return sudo(["ls", "-A", path]).split("\n").filter(Boolean);
}

async function packageClosure(names, seen = new Set()) {
  const require = createRequire(join(SKILL_ROOT, "package.json"));
  for (const name of names) {
    if (seen.has(name)) continue;
    seen.add(name);
    const manifest = require(`${name}/package.json`);
    await packageClosure(Object.keys(manifest.dependencies ?? {}), seen);
  }
  return [...seen];
}

// The checkout may sit under a home directory other accounts cannot read, so
// the module under test and its runtime dependencies are staged into a
// world-readable directory for the victim account to import.
async function stage(root) {
  const dir = join(root, "stage");
  await mkdir(join(dir, "lib"), { recursive: true });
  await cp(join(SKILL_ROOT, "lib", "publish.mjs"), join(dir, "lib", "publish.mjs"));
  for (const name of await packageClosure(["proper-lockfile"])) {
    await cp(join(SKILL_ROOT, "node_modules", name), join(dir, "node_modules", name), { recursive: true });
  }
  await writeFile(join(dir, "child.mjs"), CHILD_SOURCE);
  execFileSync("gcc", ["-shared", "-fPIC", "-o", join(dir, "swap.so"), PRELOAD_SOURCE, "-ldl"], { stdio: "pipe" });
  sudo(["chmod", "-R", "a+rX", dir]);
  return dir;
}

function victimEnv(env = {}) {
  return Object.entries({ PATH: "/usr/bin:/bin", ...env }).map(([key, value]) => `${key}=${value}`);
}

function victimCommand(stageDir, request, env) {
  return [
    "-n",
    "-u",
    VICTIM,
    "--",
    "env",
    "-i",
    ...victimEnv(env),
    process.execPath,
    join(stageDir, "child.mjs"),
    JSON.stringify(request),
  ];
}

function asVictim(stageDir, request, env = {}) {
  const result = spawnSync("sudo", victimCommand(stageDir, request, env), { encoding: "utf8" });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const lines = result.stdout.trim().split("\n");
  return JSON.parse(lines[lines.length - 1]);
}

function asVictimAsync(stageDir, request, env = {}) {
  const child = spawn("sudo", victimCommand(stageDir, request, env), { stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
  const done = new Promise((resolveDone) => {
    child.on("exit", (status) => {
      resolveDone({ status, stdout, stderr, result: JSON.parse(stdout.trim().split("\n").at(-1) || "null") });
    });
  });
  const ready = async (timeoutMs = 10_000) => {
    const started = Date.now();
    while (!stdout.includes("locked\n")) {
      if (child.exitCode != null || Date.now() - started > timeoutMs) {
        throw new Error(`holder never locked:\n${stdout}\n${stderr}`);
      }
      await new Promise((resolveSleep) => setTimeout(resolveSleep, 20));
    }
  };
  return { child, done, ready };
}

async function stickyRoot() {
  // Root-owned and sticky, like /tmp: the owner of a sticky directory could
  // still unlink other accounts' entries, which would hide a squat.
  const root = await mkdtemp(join(tmpdir(), "wolfmarkdown-lockns-"));
  await chmod(root, 0o755);
  sudo(["chown", "root:root", root]);
  sudo(["chmod", "1777", root]);
  return root;
}

async function victimTarget(root, name = "docs") {
  const dir = join(root, name);
  await mkdir(dir);
  const target = join(dir, "notes.md");
  await writeFile(target, ORIGINAL);
  sudo(["chown", "-R", `${VICTIM}:${VICTIM}`, dir]);
  return { dir, target };
}

function contentOf(path) {
  return sudo(["cat", path]);
}

function assertPublished(outcome) {
  assert.equal(outcome?.ok, true, JSON.stringify(outcome));
}

function assertNamespaceRefusal(outcome, scope) {
  assert.equal(outcome?.error?.code, "ELOCKNAMESPACE", JSON.stringify(outcome));
  assert.ok(outcome.error.message.includes(scope), outcome.error.message);
  assert.match(outcome.error.message, /remove/i);
}

test("the lock namespace resolves under the account's home, not TMPDIR, HOME or XDG variables", async () => {
  const saved = { TMPDIR: process.env.TMPDIR, HOME: process.env.HOME, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME };
  const target = join(tmpdir(), "notes.md");
  const baseline = await lockFileFor(target);
  try {
    process.env.TMPDIR = join(tmpdir(), "elsewhere");
    process.env.HOME = join(tmpdir(), "not-home");
    process.env.XDG_CACHE_HOME = join(tmpdir(), "not-cache");
    assert.equal(await lockFileFor(target), baseline);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  assert.ok(baseline.startsWith(userInfo().homedir), baseline);
  assert.ok(!baseline.startsWith(tmpdir()), baseline);
});

const ready = sudoAvailable();
const skip = !ready && !process.env.CI ? "requires Linux with passwordless sudo" : false;

test("publish lock namespace isolation between accounts", { concurrency: 1, skip }, async (t) => {
  ensureUser(ATTACKER, "/usr/sbin/nologin");
  ensureUser(VICTIM, "/usr/sbin/nologin");
  const victimUid = uidOf(VICTIM);
  const victimHome = passwdHome(VICTIM);
  const namespaceParent = join(victimHome, ".cache", "wolfmarkdown");
  const scope = join(namespaceParent, "locks");
  const legacyName = `wolfmarkdown-locks-uid${victimUid}`;
  const systemLegacy = join("/tmp", legacyName);

  async function withRoot(fn) {
    const root = await stickyRoot();
    sudo(["rm", "-rf", namespaceParent, systemLegacy]);
    try {
      await fn(root, await stage(root));
    } finally {
      sudo(["rm", "-rf", root, namespaceParent, systemLegacy]);
    }
  }

  await t.test("lock files resolve under the victim's passwd home whatever its environment says", async () => {
    await withRoot(async (root, stageDir) => {
      const { target } = await victimTarget(root);
      const envs = [
        {},
        { TMPDIR: join(root, "tmp-a"), HOME: "/nonexistent-a", XDG_RUNTIME_DIR: "/nonexistent-run", XDG_CACHE_HOME: "/nonexistent-cache" },
        { TMPDIR: root, HOME: root },
      ];
      const resolved = envs.map((env) => asVictim(stageDir, { op: "resolve", target }, env).lockFile);
      for (const lockFile of resolved) {
        assert.equal(lockFile, resolved[0]);
        assert.equal(dirname(lockFile), scope);
      }
    });
  });

  await t.test("an attacker occupying the obsolete shared temp directory no longer blocks publishing", async () => {
    await withRoot(async (root, stageDir) => {
      const { target } = await victimTarget(root);
      const unwritable = join(root, legacyName);
      sudo(["-u", ATTACKER, "mkdir", "-m", "0700", unwritable]);
      sudo(["-u", ATTACKER, "mkdir", "-m", "0700", systemLegacy]);
      assert.equal(statAs(systemLegacy).uid, uidOf(ATTACKER));

      assertPublished(asVictim(stageDir, { op: "inplace", target, original: ORIGINAL, updated: UPDATED }, { TMPDIR: root }));
      assert.equal(contentOf(target), UPDATED);
      sudo(["-u", VICTIM, "sh", "-c", `printf '%s' '${ORIGINAL}' > '${target}'`]);
      assertPublished(asVictim(stageDir, { op: "replace", target, updated: UPDATED }));
      assert.equal(contentOf(target), UPDATED);

      assert.deepEqual(listAs(unwritable), []);
      assert.deepEqual(listAs(systemLegacy), []);
    });
  });

  await t.test("an attacker's writable squat in the shared temp directory never receives the victim's locks", async () => {
    await withRoot(async (root, stageDir) => {
      const { target } = await victimTarget(root);
      const writable = join(root, legacyName);
      sudo(["-u", ATTACKER, "mkdir", "-m", "0777", writable]);
      sudo(["-u", ATTACKER, "mkdir", "-m", "0777", systemLegacy]);
      const outcome = asVictim(stageDir, { op: "inspect", target, inspect: [writable, systemLegacy] }, { TMPDIR: root });
      assert.equal(outcome.lockHeld, true, JSON.stringify(outcome));
      assert.deepEqual(outcome.inspected, { [writable]: [], [systemLegacy]: [] });
      assert.equal(listAs(scope).length, 0);
    });
  });

  await t.test("another account cannot create or occupy the per-user namespace", async () => {
    await withRoot(async (root, stageDir) => {
      const { target } = await victimTarget(root);
      const attempt = spawnSync("sudo", ["-n", "-u", ATTACKER, "mkdir", "-p", scope], { encoding: "utf8" });
      assert.notEqual(attempt.status, 0, "attacker created the victim's lock namespace");
      assert.equal(pathExists(namespaceParent), false);

      assertPublished(asVictim(stageDir, { op: "inplace", target, original: ORIGINAL, updated: UPDATED }));
      assert.equal(contentOf(target), UPDATED);
      for (const dir of [namespaceParent, scope]) {
        const info = statAs(dir);
        assert.equal(info.kind, "directory");
        assert.equal(info.uid, victimUid);
        assert.equal(info.mode, "700");
      }
      const retry = spawnSync("sudo", ["-n", "-u", ATTACKER, "mkdir", join(scope, "squat.lock")], { encoding: "utf8" });
      assert.notEqual(retry.status, 0, "attacker created an entry in the victim's lock namespace");
      assert.deepEqual(listAs(scope), []);
    });
  });

  await t.test("processes of one account with different environments exclude each other", async () => {
    await withRoot(async (root, stageDir) => {
      const { target } = await victimTarget(root);
      const holder = asVictimAsync(stageDir, { op: "hold", target }, { TMPDIR: join(root, "a"), HOME: "/nonexistent-a" });
      try {
        await holder.ready();
        const blocked = asVictim(
          stageDir,
          { op: "inplace", target, original: ORIGINAL, updated: UPDATED, timeoutMs: 300 },
          { TMPDIR: join(root, "b"), HOME: "/nonexistent-b", XDG_CACHE_HOME: "/nonexistent-cache" },
        );
        assert.match(blocked?.error?.message ?? "", /locked by another WolfMarkDown operation/, JSON.stringify(blocked));
        assert.equal(contentOf(target), ORIGINAL);
      } finally {
        holder.child.stdin.end();
      }
      const held = await holder.done;
      assert.equal(held.status, 0, held.stderr);
      assert.deepEqual(held.result, { held: true });
      assertPublished(asVictim(stageDir, { op: "inplace", target, original: ORIGINAL, updated: UPDATED }, { TMPDIR: root }));
      assert.equal(contentOf(target), UPDATED);
      assert.deepEqual(listAs(scope), []);
    });
  });

  await t.test("concurrent publishers across environments leave exactly one winner", async () => {
    await withRoot(async (root, stageDir) => {
      const { target } = await victimTarget(root);
      const runs = Array.from({ length: 6 }, (_, index) =>
        asVictimAsync(
          stageDir,
          { op: "inplace", target, original: ORIGINAL, updated: `# Candidate ${index}\n`, delayMs: 50, timeoutMs: 10_000 },
          { TMPDIR: join(root, `t${index}`), HOME: `/nonexistent-${index}` },
        ),
      );
      for (const run of runs) run.child.stdin.end();
      const outcomes = (await Promise.all(runs.map((run) => run.done))).map((done) => {
        assert.equal(done.status, 0, done.stderr);
        return done.result;
      });
      const winners = outcomes.filter((outcome) => outcome?.ok);
      assert.equal(winners.length, 1, JSON.stringify(outcomes));
      for (const outcome of outcomes.filter((entry) => !entry?.ok)) {
        assert.ok(outcome.errors?.some((error) => /changed during verification/i.test(error)), JSON.stringify(outcome));
      }
      assert.match(contentOf(target), /^# Candidate \d\n$/);
      assert.deepEqual(listAs(scope), []);
    });
  });

  await t.test("a lock directory owned by another account is never used as the namespace", async () => {
    await withRoot(async (root, stageDir) => {
      const { dir, target } = await victimTarget(root);
      sudo(["-u", VICTIM, "mkdir", "-p", "-m", "0700", namespaceParent]);
      sudo(["mkdir", "-m", "0777", scope]);
      sudo(["chown", `${ATTACKER}:${ATTACKER}`, scope]);
      for (const request of [
        { op: "inplace", target, original: ORIGINAL, updated: UPDATED },
        { op: "replace", target, updated: UPDATED },
      ]) {
        assertNamespaceRefusal(asVictim(stageDir, request), scope);
      }
      assert.equal(contentOf(target), ORIGINAL);
      assert.deepEqual(listAs(dir), ["notes.md"]);
      assert.deepEqual(listAs(scope), []);
    });
  });

  await t.test("a symlink, a non-directory or a non-0700 directory is refused and left in place", async () => {
    await withRoot(async (root, stageDir) => {
      const { dir, target } = await victimTarget(root);
      const privateDir = join(namespaceParent, "elsewhere");
      const setups = [
        { name: "symlink", setup: () => {
          sudo(["-u", VICTIM, "mkdir", "-p", "-m", "0700", privateDir]);
          sudo(["-u", VICTIM, "ln", "-s", privateDir, scope]);
        }, check: () => assert.deepEqual(listAs(privateDir), []) },
        { name: "file", setup: () => sudo(["-u", VICTIM, "sh", "-c", `printf x > '${scope}'`]), check: () => assert.equal(contentOf(scope), "x") },
        { name: "mode", setup: () => sudo(["-u", VICTIM, "mkdir", "-m", "0755", scope]), check: () => assert.equal(statAs(scope).mode, "755") },
      ];
      for (const { name, setup, check } of setups) {
        sudo(["rm", "-rf", namespaceParent]);
        sudo(["-u", VICTIM, "mkdir", "-p", "-m", "0700", namespaceParent]);
        setup();
        for (const request of [
          { op: "inplace", target, original: ORIGINAL, updated: UPDATED },
          { op: "replace", target, updated: UPDATED },
        ]) {
          const outcome = asVictim(stageDir, request);
          assertNamespaceRefusal(outcome, scope);
        }
        assert.equal(contentOf(target), ORIGINAL, name);
        assert.deepEqual(listAs(dir), ["notes.md"], name);
        check();
      }
    });
  });

  await t.test("a lock is created in the opened directory inode when that path is replaced", async () => {
    for (const op of ["inplace", "replace"]) {
      await withRoot(async (root, stageDir) => {
        const { dir, target } = await victimTarget(root);
        const bad = join(namespaceParent, "swapped-locks");
        const hold = join(namespaceParent, "held-locks");
        const log = join(namespaceParent, "lock-parents.log");
        sudo(["-u", VICTIM, "mkdir", "-p", "-m", "0700", namespaceParent]);
        sudo(["-u", VICTIM, "mkdir", "-m", "0700", scope, bad]);
        const expected = statAs(scope).inode;
        const outcome = asVictim(
          stageDir,
          { op, target, original: ORIGINAL, updated: UPDATED },
          {
            WOLF_LOCK_SCOPE: scope,
            WOLF_LOCK_BAD: bad,
            WOLF_LOCK_HOLD: hold,
            WOLF_LOCK_LOG: log,
            LD_PRELOAD: join(stageDir, "swap.so"),
          },
        );
        assertPublished(outcome);
        assert.equal(contentOf(target), UPDATED);
        assert.deepEqual(listAs(dir), ["notes.md"]);
        const recorded = contentOf(log).split("\n").map((line) => line.trim()).filter(Boolean);
        assert.ok(recorded.length >= 1, "no lock directory was created");
        for (const line of recorded) assert.equal(line, expected);
        if (pathExists(bad)) assert.deepEqual(listAs(bad), []);
        assert.deepEqual(listAs(scope), []);
      });
    }
  });
});
