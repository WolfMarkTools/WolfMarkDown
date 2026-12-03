import { createHash, randomBytes } from "node:crypto";
import lockfile from "proper-lockfile";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, realpath, rename, stat, unlink } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { dirname, basename, isAbsolute, join, resolve } from "node:path";

async function lstatOrNull(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function ancestorChain(path) {
  const chain = [];
  let current = resolve(path);
  while (true) {
    chain.push(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return chain;
}

async function benignSymlinkAncestors() {
  const allowed = new Set();
  for (const base of [process.cwd(), tmpdir()]) {
    const starts = [resolve(base)];
    try {
      starts.push(await realpath(base));
    } catch {
      // The base may not exist yet.
    }
    for (const start of starts) {
      for (const node of ancestorChain(start)) allowed.add(node);
    }
  }
  return allowed;
}

export async function assertRegularFileOrMissing(path, label = "Destination") {
  const absolute = resolve(path);
  const benign = await benignSymlinkAncestors();
  let current = absolute;
  let first = true;
  while (true) {
    const info = await lstatOrNull(current);
    if (info?.isSymbolicLink() && (first || !benign.has(current))) {
      throw new Error(
        first
          ? `${label} is a symlink and will not be followed: ${path}`
          : `${label} path traverses a symlink: ${current}`,
      );
    }
    if (first && info && !info.isSymbolicLink() && !info.isFile()) {
      throw new Error(
        info.isDirectory() ? `${label} is a directory: ${path}` : `${label} is not a regular file: ${path}`,
      );
    }
    const parent = dirname(current);
    if (parent === current) break;
    first = false;
    current = parent;
  }
}

const WINDOWS_REPLACE_CODES = new Set(["EPERM", "EEXIST", "EACCES", "EBUSY"]);

function tempSibling(path) {
  return join(dirname(path), `.wolfmarkdown-${randomBytes(8).toString("hex")}.tmp`);
}

export async function resolvedFilePath(path) {
  const absolute = resolve(path);
  try {
    return await realpath(absolute);
  } catch (error) {
    if (error?.code === "ENOENT") return absolute;
    throw error;
  }
}

export async function assertDistinctPath(output, sources, message) {
  const outputResolved = await resolvedFilePath(output);
  for (const source of sources) {
    if (!source || source === "-") continue;
    if ((await resolvedFilePath(source)) === outputResolved) throw new Error(message);
  }
}

async function readUtf8OrNull(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    return null;
  }
}

function concurrentChange(current, originalText, candidateText) {
  return current != null && current !== originalText && current !== candidateText;
}

const LOCK_STALE_MS = 10_000;

// Locks coordinate cooperating WolfMarkDown processes running as the same OS
// account. The namespace lives under that account's home directory as the OS
// records it (the passwd entry on POSIX, the profile directory on Windows),
// never under TMPDIR, HOME or XDG_* variables. Every process of one account
// therefore resolves the same namespace whatever its environment, and no
// other account can create or occupy entries in it. Locking is advisory:
// writers that do not use these helpers are still caught by the
// concurrent-change check, but their writes are not serialised.
const LOCK_SCOPE_SEGMENTS = {
  win32: ["AppData", "Local", "WolfMarkDown", "locks"],
  darwin: ["Library", "Caches", "WolfMarkDown", "locks"],
};
const DEFAULT_LOCK_SCOPE_SEGMENTS = [".cache", "wolfmarkdown", "locks"];

function currentUid() {
  return typeof process.getuid === "function" ? process.getuid() : null;
}

function lockNamespaceError(message, cause) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.code = "ELOCKNAMESPACE";
  return error;
}

function unusableScope(scope, reason, cause) {
  return lockNamespaceError(
    `WolfMarkDown lock directory ${scope} ${reason}; refusing to use it. ` +
      "Remove it so WolfMarkDown can recreate it as a private directory (owner-only, mode 0700).",
    cause,
  );
}

function accountHomeDir() {
  let home;
  try {
    home = userInfo().homedir;
  } catch (error) {
    throw lockNamespaceError("Cannot resolve the current account's home directory for WolfMarkDown publish locks.", error);
  }
  if (typeof home !== "string" || !isAbsolute(home)) {
    throw lockNamespaceError(`The current account's home directory is not an absolute path: ${home}`);
  }
  return home;
}

function lockScopeDir() {
  return join(accountHomeDir(), ...(LOCK_SCOPE_SEGMENTS[process.platform] ?? DEFAULT_LOCK_SCOPE_SEGMENTS));
}

const SCOPE_OPEN_REFUSALS = new Set(["ELOOP", "ENOTDIR", "EACCES", "EPERM", "EMLINK"]);

function sameInode(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

async function createScope(scope) {
  try {
    await mkdir(dirname(scope), { recursive: true, mode: 0o700 });
  } catch (error) {
    throw lockNamespaceError(`Cannot create the WolfMarkDown lock directory parent ${dirname(scope)}.`, error);
  }
  try {
    await mkdir(scope, { mode: 0o700 });
    return true;
  } catch (error) {
    if (error?.code === "EEXIST") return false;
    throw lockNamespaceError(`Cannot create the WolfMarkDown lock directory ${scope}.`, error);
  }
}

function boundByName(scope, info, close) {
  // No descriptor-relative paths: use the name, and refuse if it no longer
  // refers to the directory that was verified.
  const assertUnchanged = async () => {
    const current = await lstat(scope, { bigint: true }).catch(() => null);
    if (!current || !sameInode(current, info)) throw unusableScope(scope, "was replaced while in use");
  };
  return { scope, base: scope, assertUnchanged, close };
}

// Windows has no uid or POSIX mode bits to verify and cannot open a directory
// as a file; the profile directory's ACL keeps the namespace per-account, and
// junctions or symlinks at the scope path are refused.
async function openWindowsScope(scope) {
  await createScope(scope);
  const info = await lstat(scope, { bigint: true });
  if (info.isSymbolicLink() || !info.isDirectory()) throw unusableScope(scope, "is not a real directory");
  return boundByName(scope, info, async () => {});
}

// Binds the lock directory to an open descriptor verified as a real directory
// owned by this account with mode 0700. Lock paths are resolved through that
// descriptor where the platform allows it, so a directory swapped in under
// the same name later is never used.
async function openLockScope() {
  const scope = lockScopeDir();
  const uid = currentUid();
  if (uid == null) return openWindowsScope(scope);
  const created = await createScope(scope);
  let handle;
  try {
    handle = await open(scope, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch (error) {
    if (SCOPE_OPEN_REFUSALS.has(error?.code)) {
      throw unusableScope(scope, "is not a private directory owned by the current user", error);
    }
    throw error;
  }
  try {
    let info = await handle.stat({ bigint: true });
    if (!info.isDirectory()) throw unusableScope(scope, "is not a directory");
    if (info.uid !== BigInt(uid)) throw unusableScope(scope, `is owned by uid ${info.uid}, not uid ${uid}`);
    if (created && (info.mode & 0o777n) !== 0o700n) {
      await handle.chmod(0o700);
      info = await handle.stat({ bigint: true });
    }
    if ((info.mode & 0o777n) !== 0o700n) {
      throw unusableScope(scope, `has mode ${(info.mode & 0o777n).toString(8).padStart(4, "0")}, not 0700`);
    }
    const close = () => handle.close();
    const viaFd = `/proc/self/fd/${handle.fd}`;
    const fdInfo = await stat(viaFd, { bigint: true }).catch(() => null);
    if (fdInfo && sameInode(fdInfo, info)) {
      return { scope, base: viaFd, assertUnchanged: async () => {}, close };
    }
    return boundByName(scope, info, close);
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

async function canonicalDest(dest) {
  try {
    return await realpath(dest);
  } catch {
    try {
      return join(await realpath(dirname(dest)), basename(dest));
    } catch {
      return resolve(dest);
    }
  }
}

async function lockKeyFor(dest) {
  return `${createHash("sha256").update(await canonicalDest(dest)).digest("hex")}.lock`;
}

export async function lockFileFor(dest) {
  return join(lockScopeDir(), await lockKeyFor(dest));
}

function lockConflict(dest) {
  return new Error(`Destination is locked by another WolfMarkDown operation: ${dest}`);
}

// Exclusive publishing uses proper-lockfile (atomic directory creation, live
// mtime refresh while held, stale takeover, compromise detection) over a
// canonical per-destination key. A live lock is never reclaimed by age: only
// a lock whose owner is gone, or whose mtime has gone stale, can be taken
// over. Waiting is bounded by timeoutMs.
export async function acquireDestinationLock(dest, { timeoutMs = 10_000 } = {}) {
  const canonical = await canonicalDest(dest);
  const key = await lockKeyFor(dest);
  const scope = await openLockScope();
  const lockFile = join(scope.scope, key);
  let compromised = null;
  let release;
  try {
    release = await lockfile.lock(canonical, {
      realpath: false,
      lockfilePath: join(scope.base, key),
      stale: LOCK_STALE_MS,
      retries:
        timeoutMs <= 0
          ? 0
          : { retries: Math.max(1, Math.ceil(timeoutMs / 50)), minTimeout: 25, maxTimeout: 50 },
      onCompromised: (error) => {
        compromised = error;
      },
    });
  } catch (error) {
    await scope.close().catch(() => {});
    if (error?.code === "ELOCKED") throw lockConflict(dest);
    throw error;
  }
  const releaseAll = async () => {
    await release().catch(() => {});
    await scope.close().catch(() => {});
  };
  try {
    await scope.assertUnchanged();
  } catch (error) {
    await releaseAll();
    throw error;
  }
  return {
    lockFile,
    checkOwnership: () => {
      if (compromised) throw new Error(`Destination lock was compromised for ${dest}; refusing to write.`);
    },
    release: releaseAll,
  };
}

export async function withDestinationLock(dest, fn, options = {}) {
  const { lockFile, checkOwnership, release } = await acquireDestinationLock(dest, options);
  try {
    return await fn({ lockFile, checkOwnership });
  } finally {
    await release();
  }
}

export async function replaceInto(tmp, path, { platform = process.platform, renameFn = rename, unlinkFn = unlink } = {}) {
  try {
    await renameFn(tmp, path);
    return;
  } catch (error) {
    if (platform !== "win32" || !WINDOWS_REPLACE_CODES.has(error?.code)) throw error;
  }
  const existing = await lstatOrNull(path);
  if (!existing) {
    await renameFn(tmp, path);
    return;
  }
  const backup = `${path}.${randomBytes(8).toString("hex")}.bak`;
  await renameFn(path, backup);
  try {
    await renameFn(tmp, path);
  } catch (error) {
    await renameFn(backup, path);
    throw error;
  }
  await unlinkFn(backup).catch(() => {});
}

export async function atomicWriteFile(path, text) {
  await assertRegularFileOrMissing(path);
  await mkdir(dirname(path), { recursive: true });
  const tmp = tempSibling(path);
  try {
    const handle = await open(tmp, "wx");
    try {
      await handle.writeFile(text);
    } finally {
      await handle.close();
    }
    await replaceInto(tmp, path);
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
}

export async function restoreOriginal(path, originalText) {
  await atomicWriteFile(path, originalText);
}

export async function writeExistingIfValid(path, originalText, candidateText, verify, options = {}) {
  await assertRegularFileOrMissing(path);
  const result = await verify(candidateText);
  return withDestinationLock(
    path,
    async ({ checkOwnership }) => {
      await assertRegularFileOrMissing(path);
      const current = await readUtf8OrNull(path);
      if (concurrentChange(current, originalText, candidateText)) {
        return { ok: false, errors: ["Destination changed during verification; refusing to overwrite."] };
      }
      if (!result.ok) {
        if (current === candidateText) {
          checkOwnership();
          await atomicWriteFile(path, originalText);
        }
        return { ok: false, errors: result.errors ?? ["Verification failed."] };
      }
      checkOwnership();
      await atomicWriteFile(path, candidateText);
      return { ok: true };
    },
    options,
  );
}

export async function publishNewFile(dest, candidateText, verify, { replace = false, lockTimeoutMs } = {}) {
  await assertRegularFileOrMissing(dest);
  const existing = await lstatOrNull(dest);
  if (existing && !replace) {
    throw new Error(`Destination exists and replacement was not authorised: ${dest}`);
  }
  const snapshot = existing ? await readFile(dest, "utf8") : null;
  const result = await verify(candidateText);
  if (!result.ok) {
    return { ok: false, errors: result.errors ?? ["Verification failed."] };
  }
  await mkdir(dirname(dest), { recursive: true });
  if (replace) {
    return withDestinationLock(
      dest,
      async ({ checkOwnership }) => {
        await assertRegularFileOrMissing(dest);
        const current = await readUtf8OrNull(dest);
        if (concurrentChange(current, snapshot, candidateText)) {
          return { ok: false, errors: ["Destination changed during verification; refusing to overwrite."] };
        }
        checkOwnership();
        await atomicWriteFile(dest, candidateText);
        return { ok: true };
      },
      lockTimeoutMs == null ? {} : { timeoutMs: lockTimeoutMs },
    );
  }
  try {
    await assertRegularFileOrMissing(dest);
    const handle = await open(dest, "wx");
    try {
      await handle.writeFile(candidateText);
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error?.code === "EEXIST") {
      throw new Error(`Destination exists and replacement was not authorised: ${dest}`);
    }
    throw error;
  }
  return { ok: true };
}
