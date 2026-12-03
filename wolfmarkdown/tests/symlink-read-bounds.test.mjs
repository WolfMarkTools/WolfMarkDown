import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { formatMarkdown } from "../lib/format.mjs";
import { hashText } from "../lib/report.mjs";
import { skillRoot } from "./helpers.mjs";

const formatScript = join(skillRoot, "scripts/format-markdown.mjs");
const scaffoldScript = join(skillRoot, "scripts/scaffold-markdown.mjs");
const verifyScript = join(skillRoot, "scripts/verify-markdown.mjs");
const evaluateScript = join(skillRoot, "scripts/evaluate-semantic.mjs");
const source = "# Title\n\nHello.\n";
const heapMb = "128";
const oomPattern = /FATAL ERROR|heap out of memory|Allocation failed|JavaScript heap/i;
const symlinkPattern = /symlink|symbolic link|ELOOP/i;
const sizePattern = /too large|byte limit|size limit|maximum|exceed|refusing to (read|buffer)/i;

let formatted = source;
let poisonLib = "";

test.before(async () => {
  formatted = await formatMarkdown(source);
  const build = await mkdtemp(join(tmpdir(), "wolfmarkdown-poison-"));
  poisonLib = join(build, "poison-nofollow.so");
  execFileSync("gcc", [
    "-shared",
    "-fPIC",
    "-Werror",
    "-o",
    poisonLib,
    join(skillRoot, "tests", "poison-nofollow.c"),
    "-ldl",
  ]);
});

const rssCeilingKb = 160 * 1024;

function run(args, { stdin = null, env = {}, timeout = 8000 } = {}) {
  return new Promise((resolve) => {
    const zeroFd = stdin === "zero" ? openSync("/dev/zero", "r") : null;
    const child = spawn(process.execPath, [`--max-old-space-size=${heapMb}`, ...args], {
      cwd: skillRoot,
      env: { ...process.env, ...env },
      stdio: [zeroFd == null ? "pipe" : zeroFd, "pipe", "pipe"],
    });
    if (zeroFd != null) closeSync(zeroFd);
    if (zeroFd == null) child.stdin.end(stdin ?? "");
    let stdout = "";
    let stderr = "";
    let unbounded = false;
    child.stdout.on("data", (chunk) => {
      if (stdout.length < 64_000) stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 64_000) stderr += chunk;
    });
    const watch = setInterval(() => {
      try {
        const status = readFileSync(`/proc/${child.pid}/status`, "utf8");
        const rss = Number(status.match(/VmRSS:\s+(\d+)/u)?.[1] ?? 0);
        if (rss > rssCeilingKb) {
          unbounded = true;
          child.kill("SIGKILL");
        }
      } catch {
        // The process has already exited.
      }
    }, 40);
    const timer = setTimeout(() => child.kill("SIGKILL"), timeout);
    child.on("close", (status, signal) => {
      clearInterval(watch);
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr, unbounded });
    });
  });
}

function outputOf(result) {
  return `${result.stdout}\n${result.stderr}`;
}

function assertBounded(name, result) {
  const output = outputOf(result);
  assert.equal(result.unbounded, false, `${name} kept allocating past ${rssCeilingKb} KiB`);
  assert.equal(result.signal, null, `${name} was killed (${result.signal})\n${output.slice(-500)}`);
  assert.doesNotMatch(output, oomPattern, `${name} exhausted the heap\n${output.slice(-500)}`);
}

async function refuse(name, args, { stdin = null, kind, env = {} } = {}) {
  const result = await run(args, { stdin, env });
  assertBounded(name, result);
  assert.equal(result.status, 1, `${name} exited ${result.status}\n${outputOf(result).slice(0, 500)}`);
  assert.match(outputOf(result), kind === "size" ? sizePattern : symlinkPattern, name);
  return result;
}

async function noTempFiles(dir, name) {
  const names = await readdir(dir);
  assert.equal(
    names.some((entry) => entry.startsWith(".wolfmarkdown-")),
    false,
    `${name} left a temporary file behind`,
  );
}

async function stillSymlink(path, target, name) {
  const info = await lstat(path);
  assert.equal(info.isSymbolicLink(), true, `${name} replaced the symlink`);
  assert.equal(await readlink(path), target, name);
}

async function makeTree(dir) {
  const real = join(dir, "real");
  await mkdir(real);
  await writeFile(join(real, "notes.md"), formatted);
  const linked = join(dir, "linked");
  await symlink(real, linked);
  return join(linked, "notes.md");
}

async function poisonEnv(dir, target) {
  const marker = join(dir, `poison-armed-${target.split("/").pop()}.txt`);
  return {
    marker,
    env: {
      LD_PRELOAD: poisonLib,
      WOLFMD_POISON_PATH: target,
      WOLFMD_POISON_MARKER: marker,
    },
  };
}

async function replaceFile(path, text) {
  await rm(path, { force: true });
  await writeFile(path, text);
}

test("bounded reads still accept an ordinary file and a short standard input", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wolfmarkdown-bounds-ok-"));
  try {
    const file = join(dir, "notes.md");
    await writeFile(file, formatted);
    const checked = await run([formatScript, file, "--check"]);
    assertBounded("format --check", checked);
    assert.equal(checked.status, 0, checked.stderr);
    const piped = await run([scaffoldScript, "-"], { stdin: formatted });
    assertBounded("scaffold stdin", piped);
    assert.equal(piped.status, 0, piped.stderr);
    assert.match(piped.stdout, /Headings: 1/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("format, scaffold, verify, and semantic eval refuse to follow a symlink", { timeout: 60_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "wolfmarkdown-symlink-file-"));
  try {
    const real = join(dir, "real.md");
    const link = join(dir, "link.md");
    const endless = join(dir, "endless.md");
    const invariants = join(dir, "invariants.json");
    await writeFile(real, formatted);
    await symlink(real, link);
    await symlink("/dev/zero", endless);
    await writeFile(invariants, JSON.stringify({
      version: 1,
      sourceSha256: hashText(formatted),
      preserve: { headings: ["Title"] },
    }));

    await refuse("format --stdout finite symlink", [formatScript, link, "--stdout"]);
    await refuse("format --check finite symlink", [formatScript, link, "--check"]);
    await refuse("scaffold finite symlink", [scaffoldScript, link]);
    await refuse("verify --integrity-from finite symlink", [verifyScript, real, "--integrity-from", link, "--json"]);
    await refuse("verify --invariants finite symlink", [
      verifyScript, real, "--integrity-from", real, "--invariants", link, "--json",
    ]);
    await refuse("evaluate-semantic source symlink", [
      evaluateScript, "--case", "policy-specification-recovery", link, real, "--json",
    ]);
    await refuse("evaluate-semantic candidate symlink", [
      evaluateScript, "--case", "policy-specification-recovery", real, link, "--json",
    ]);

    for (const [name, args] of [
      ["format write", [formatScript, endless]],
      ["format --stdout", [formatScript, endless, "--stdout"]],
      ["format --check", [formatScript, endless, "--check"]],
      ["scaffold", [scaffoldScript, endless]],
      ["verify --integrity-from", [verifyScript, real, "--integrity-from", endless, "--json"]],
      ["verify --invariants", [verifyScript, real, "--integrity-from", real, "--invariants", endless, "--json"]],
      ["evaluate-semantic source", [evaluateScript, "--case", "policy-specification-recovery", endless, real, "--json"]],
      ["evaluate-semantic candidate", [evaluateScript, "--case", "policy-specification-recovery", real, endless, "--json"]],
    ]) {
      await refuse(name, args);
      await noTempFiles(dir, name);
      await stillSymlink(endless, "/dev/zero", name);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("reads refuse a path that traverses a symlink before opening the target", { timeout: 60_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "wolfmarkdown-symlink-ancestor-"));
  try {
    const finite = await makeTree(dir);
    await refuse("format --stdout ancestor", [formatScript, finite, "--stdout"]);
    await refuse("scaffold ancestor", [scaffoldScript, finite]);
    const candidate = join(dir, "candidate.md");
    await writeFile(candidate, formatted);
    await refuse("verify --integrity-from ancestor", [verifyScript, candidate, "--integrity-from", finite, "--json"]);

    const deviceDir = join(dir, "device-real");
    await mkdir(deviceDir);
    const deviceFile = join(deviceDir, "notes.md");
    await symlink("/dev/zero", deviceFile);
    const deviceLink = join(dir, "device-link");
    await symlink(deviceDir, deviceLink);
    const endless = join(deviceLink, "notes.md");
    for (const [name, args] of [
      ["format ancestor device", [formatScript, endless, "--stdout"]],
      ["scaffold ancestor device", [scaffoldScript, endless]],
      ["verify ancestor device", [verifyScript, candidate, "--integrity-from", endless, "--json"]],
    ]) {
      await refuse(name, args);
      await stillSymlink(deviceFile, "/dev/zero", name);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("standard input is refused once it exceeds the read bound", { timeout: 60_000 }, async () => {
  for (const [name, args] of [
    ["format --stdout", [formatScript, "-", "--stdout"]],
    ["format --check", [formatScript, "-", "--check"]],
    ["scaffold", [scaffoldScript, "-"]],
    ["verify", [verifyScript, "-"]],
  ]) {
    await refuse(name, args, { stdin: "zero", kind: "size" });
  }
});

test("a symlink swapped in after the path is looked up is not read", { timeout: 60_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "wolfmarkdown-toctou-"));
  try {
    const target = join(dir, "wolfmarkdown-unbounded-target.md");
    const other = join(dir, "other.md");
    const invariants = join(dir, "invariants.json");
    await replaceFile(target, formatted);
    await replaceFile(other, formatted);
    await writeFile(invariants, JSON.stringify({
      version: 1,
      sourceSha256: hashText(formatted),
      preserve: { headings: ["Title"] },
    }));
    const { env, marker } = await poisonEnv(dir, target);

    const stdout = await run([formatScript, target, "--stdout"], { env });
    assertBounded("format --stdout", stdout);
    assert.equal(stdout.status, 0, stdout.stderr);
    assert.equal(stdout.stdout, formatted);
    assert.equal(await readFile(marker, "utf8"), "armed\n");

    await replaceFile(target, formatted);
    const checked = await run([formatScript, target, "--check"], { env });
    assertBounded("format --check", checked);
    assert.equal(checked.status, 0, checked.stderr);
    assert.match(checked.stdout, /already formatted/);

    await replaceFile(target, formatted);
    const written = await run([formatScript, target], { env });
    assertBounded("format write", written);
    assert.equal(written.status, 0, written.stderr);
    assert.equal(await readFile(target, "utf8"), formatted);
    assert.equal((await lstat(target)).isFile(), true);

    await replaceFile(target, formatted);
    const scaffold = await run([scaffoldScript, target], { env });
    assertBounded("scaffold", scaffold);
    assert.equal(scaffold.status, 0, scaffold.stderr);
    assert.match(scaffold.stdout, /Headings: 1/);

    await replaceFile(target, formatted);
    const verified = await run([verifyScript, target, "--json"], { env });
    assertBounded("verify file", verified);
    assert.equal(verified.status, 0, verified.stderr);
    assert.match(verified.stdout, /"ok": true/);

    await replaceFile(target, formatted);
    const directory = await run([verifyScript, dir, "--json"], { env });
    assertBounded("verify directory", directory);
    assert.equal(directory.status, 0, directory.stderr);
    assert.match(directory.stdout, /"ok": true/);

    await replaceFile(target, formatted);
    const integrity = await run([verifyScript, other, "--integrity-from", target, "--json"], { env });
    assertBounded("verify integrity", integrity);
    assert.equal(integrity.status, 0, integrity.stderr);
    assert.match(integrity.stdout, /"integrity": "pass"/);

    const poisonInvariants = await poisonEnv(dir, invariants);
    const declared = await run(
      [verifyScript, other, "--integrity-from", other, "--invariants", invariants, "--json"],
      { env: poisonInvariants.env },
    );
    assertBounded("verify invariants", declared);
    assert.equal(declared.status, 0, declared.stderr);
    assert.match(declared.stdout, /"invariants": "pass"/);
    assert.equal(await readFile(poisonInvariants.marker, "utf8"), "armed\n");

    const unique = "# UniqueWolfHeading\n\nHello.\n";
    const sourceFile = join(dir, "source.md");
    const candidate = join(dir, "candidate.md");
    await replaceFile(sourceFile, unique);
    await replaceFile(candidate, unique);
    const poisonCandidate = await poisonEnv(dir, candidate);
    const evaluated = await run(
      [evaluateScript, "--case", "policy-specification-recovery", sourceFile, candidate, "--json"],
      { env: poisonCandidate.env },
    );
    assertBounded("evaluate-semantic", evaluated);
    assert.match(evaluated.stdout, /UniqueWolfHeading/);
    assert.equal(await readFile(poisonCandidate.marker, "utf8"), "armed\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
