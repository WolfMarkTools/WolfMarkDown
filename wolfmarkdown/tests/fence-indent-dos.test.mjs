import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { assertFencesBalanced, lineFenceStates } from "../lib/fences.mjs";
import { previewDocuments } from "../lib/preview.mjs";
import { documentScaffold } from "../lib/scaffold.mjs";
import { verifyMarkdown } from "../lib/validate.mjs";
import { skillRoot } from "./helpers.mjs";

// Budgets are relative to the same document without the extra indent, where
// fenceAllowedAt returns immediately. They fail while each indented line
// rescans the prefix, and they pass for a linear scan or an early rejection.
const DIRECT_LINES = 10_000;
const VERIFY_LINES = 8_000;
const SCAFFOLD_LINES = 12_000;

function repeat(line, count) {
  return `${line}\n`.repeat(count);
}

function measure(fn) {
  const started = performance.now();
  try {
    const value = fn();
    return { ms: performance.now() - started, value };
  } catch (error) {
    return { ms: performance.now() - started, error };
  }
}

async function measureAsync(fn) {
  const started = performance.now();
  try {
    const value = await fn();
    return { ms: performance.now() - started, value };
  } catch (error) {
    return { ms: performance.now() - started, error };
  }
}

function averageMs(fn, runs) {
  let total = 0;
  for (let index = 0; index < runs; index += 1) total += measure(fn).ms;
  return total / runs;
}

function assertWithinFactor(label, attackMs, controlMs, factor) {
  assert.ok(controlMs > 0, `${label}: control measurement was empty`);
  const limit = controlMs * factor;
  assert.ok(
    attackMs <= limit,
    `${label} took ${attackMs.toFixed(1)}ms; limit is ${limit.toFixed(1)}ms (${factor}× the ${controlMs.toFixed(1)}ms control)`,
  );
}

function assertOutside(states) {
  assert.equal(states.open, null);
  assert.equal(
    states.inside.some(Boolean),
    false,
    "indented lines below a non-list must stay outside fences",
  );
}

function assertStillOpen(states) {
  assert.ok(states.open, "an indented closer must not end a fence opened at column 0");
  assert.equal(states.inside.every(Boolean), true);
}

describe("fence indent scans", { concurrency: false }, () => {
  test("ordinary fence decisions stay intact on short documents", () => {
    const documentIndent = assertFencesBalanced("# Title\n\n    ```js\n    const value = 1;\n");
    assert.equal(documentIndent.ok, true);

    const nested = assertFencesBalanced("# Title\n\n- item\n\n    ```js\n    const value = 1;\n    ```\n");
    assert.equal(nested.ok, true);

    const tooDeep = assertFencesBalanced("# Title\n\n- item\n        ```js\n        const value = 1;\n");
    assert.equal(tooDeep.ok, true);

    const unclosed = assertFencesBalanced("# Title\n\n```js\nconst value = 1;\n");
    assert.equal(unclosed.ok, false);

    const closed = lineFenceStates("```js\nconst value = 1;\n```\n");
    assert.equal(closed.open, null);
    assert.deepEqual(closed.inside, [true, true, true, false]);
  });

  test("opening scan stays linear for four-space lines", () => {
    const attack = repeat("    x", DIRECT_LINES);
    const control = repeat("x", DIRECT_LINES);
    lineFenceStates(repeat("x", 200));
    const controlMs = averageMs(() => lineFenceStates(control), 5);
    const attackRun = measure(() => lineFenceStates(attack));
    assertWithinFactor("lineFenceStates on four-space lines", attackRun.ms, controlMs, 20);
    if (!attackRun.error) assertOutside(attackRun.value);
  });

  test("opening scan stays linear below a shallower non-list line", () => {
    const attack = `paragraph\n${repeat("    ```", DIRECT_LINES)}`;
    const control = `paragraph\n${repeat("x", DIRECT_LINES)}`;
    const controlMs = averageMs(() => lineFenceStates(control), 5);
    const attackRun = measure(() => lineFenceStates(attack));
    assertWithinFactor("lineFenceStates below a shallower line", attackRun.ms, controlMs, 20);
    if (!attackRun.error) assertOutside(attackRun.value);
  });

  test("closing scan stays linear for indented lines inside an open fence", () => {
    const attack = `\`\`\`js\n${repeat("    ```", DIRECT_LINES)}`;
    const control = `\`\`\`js\n${repeat("x", DIRECT_LINES)}`;
    const controlMs = averageMs(() => lineFenceStates(control), 5);
    const attackRun = measure(() => lineFenceStates(attack));
    assertWithinFactor("closing scan inside an open fence", attackRun.ms, controlMs, 20);
    if (!attackRun.error) assertStillOpen(attackRun.value);
  });

  test("opening scan stays linear for tab-indented lines", () => {
    const attack = repeat("\tx", DIRECT_LINES);
    const control = repeat("x", DIRECT_LINES);
    const controlMs = averageMs(() => lineFenceStates(control), 5);
    const attackRun = measure(() => lineFenceStates(attack));
    assertWithinFactor("lineFenceStates on tab-indented lines", attackRun.ms, controlMs, 20);
    if (!attackRun.error) assertOutside(attackRun.value);
  });

  test("assertFencesBalanced stays linear for four-space lines", () => {
    const attack = repeat("    x", DIRECT_LINES);
    const control = repeat("x", DIRECT_LINES);
    const controlMs = averageMs(() => assertFencesBalanced(control), 5);
    const attackRun = measure(() => assertFencesBalanced(attack));
    assertWithinFactor("assertFencesBalanced on four-space lines", attackRun.ms, controlMs, 20);
    if (!attackRun.error) assert.equal(attackRun.value.ok, true);
  });

  test("verifyMarkdown fence scans stay linear for four-space lines", async () => {
    const attack = repeat("    x", VERIFY_LINES);
    const control = repeat("x", VERIFY_LINES);
    const controlRun = await measureAsync(() => verifyMarkdown(control));
    const attackRun = await measureAsync(() => verifyMarkdown(attack));
    assert.ifError(controlRun.error);
    assertWithinFactor("verifyMarkdown", attackRun.ms, controlRun.ms, 2);
    if (attackRun.error) return;

    const attackParse = attackRun.value.timings.parseMs;
    const controlParse = controlRun.value.timings.parseMs;
    assertWithinFactor("verifyMarkdown source-table fence scan", attackParse, controlParse, 3);

    const attackGap = unaccountedMs(attackRun.value.timings);
    const controlGap = unaccountedMs(controlRun.value.timings);
    assertWithinFactor("verifyMarkdown fence-balance and whitespace scans", attackGap, controlGap, 3);
  });

  test("documentScaffold stays linear for four-space lines", () => {
    const attack = repeat("    x", SCAFFOLD_LINES);
    const control = repeat("x", SCAFFOLD_LINES);
    const controlRun = measure(() => documentScaffold(control));
    const attackRun = measure(() => documentScaffold(attack));
    assert.ifError(controlRun.error);
    assertWithinFactor("documentScaffold", attackRun.ms, controlRun.ms, 2);
    if (!attackRun.error) assert.equal(attackRun.value.pipeRuns.length, 0);
  });

  test("previewDocuments stays linear for four-space lines", async () => {
    const attack = repeat("    x", VERIFY_LINES);
    const control = repeat("x", VERIFY_LINES);
    const controlRun = await measureAsync(() => previewDocuments(control, control));
    const attackRun = await measureAsync(() => previewDocuments(attack, attack));
    assert.ifError(controlRun.error);
    assertWithinFactor("previewDocuments", attackRun.ms, controlRun.ms, 2);
  });

  test("verify CLI stays linear for a four-space Markdown file", async () => {
    await assertCliLinear("verify-markdown.mjs", VERIFY_LINES, 2);
  });

  test("scaffold CLI stays linear for a four-space Markdown file", async () => {
    await assertCliLinear("scaffold-markdown.mjs", SCAFFOLD_LINES, 2);
  });
});

function unaccountedMs(timings) {
  const accounted = ["parseMs", "prettierMs", "citationsMs", "markdownlintMs", "integrityMs", "ordinalsMs", "recordsMs", "invariantsMs"]
    .reduce((sum, key) => sum + (timings[key] ?? 0), 0);
  return timings.totalMs - accounted;
}

function runCli(script, file) {
  const started = performance.now();
  const ran = spawnSync(process.execPath, [join(skillRoot, "scripts", script), file, "--json"], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  return { ms: performance.now() - started, ran };
}

async function assertCliLinear(script, lines, factor) {
  const directory = await mkdtemp(join(tmpdir(), "wolfmarkdown-fence-"));
  const attackPath = join(directory, "attack.md");
  const controlPath = join(directory, "control.md");
  try {
    await writeFile(attackPath, repeat("    x", lines));
    await writeFile(controlPath, repeat("x", lines));
    const controlRun = runCli(script, controlPath);
    const attackRun = runCli(script, attackPath);
    assert.equal(controlRun.ran.error, undefined);
    assert.notEqual(controlRun.ran.status, null, controlRun.ran.stderr);
    assert.equal(attackRun.ran.error, undefined);
    assert.notEqual(attackRun.ran.status, null, attackRun.ran.error?.message ?? attackRun.ran.stderr);
    assertWithinFactor(script, attackRun.ms, controlRun.ms, factor);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
