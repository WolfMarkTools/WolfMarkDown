import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { checkRecordPreservation } from "../lib/preservation.mjs";
import { hashText } from "../lib/report.mjs";
import { evaluateRecordBoundaries, evaluateSemanticProperties } from "../lib/semantic-eval.mjs";
import { verifyMarkdown } from "../lib/validate.mjs";
import { skillRoot } from "./helpers.mjs";

// Four times as many records. The nested claimed-line scan grows by well
// more than 8x across that step (about 16x to 50x on the paths below). One
// indexed pass over the lines grows by about 4x. Budgets are wall-clock
// ceilings for the larger document so a uniformly slow stub still fails.
const SMALL_COUNT = 800;
const LARGE_COUNT = 3200;
const MAX_GROWTH = 8;
const MATCH_BUDGET_MS = 2000;
const VERIFY_BUDGET_MS = 3000;

const verifyScript = join(skillRoot, "scripts", "verify-markdown.mjs");

function ledger(count, { list = false, spoil = false } = {}) {
  const lines = ["# Ledger", "", "## Sources", ""];
  for (let index = 0; index < count; index += 1) {
    const value = spoil && index === count - 1 ? "removed" : `v${index}`;
    const marker = list ? "- " : "";
    lines.push(`${marker}[${(index % 999) + 1}] ${value}`);
  }
  lines.push("");
  return lines.join("\n");
}

function recordIdentities(count) {
  return Array.from({ length: count }, (_, index) => [`[${(index % 999) + 1}]`, `v${index}`]);
}

function spoiledValue(count) {
  return `v${count - 1}`;
}

function elapsedMs(started) {
  return performance.now() - started;
}

function assertCost(label, smallMs, largeMs, budgetMs) {
  const growth = largeMs / Math.max(smallMs, 1);
  assert.ok(
    growth < MAX_GROWTH,
    `${label} took ${largeMs.toFixed(0)}ms for ${LARGE_COUNT} records after ${smallMs.toFixed(0)}ms for ${SMALL_COUNT} (${growth.toFixed(1)}x, limit ${MAX_GROWTH}x)`,
  );
  assert.ok(
    largeMs < budgetMs,
    `${label} took ${largeMs.toFixed(0)}ms for ${LARGE_COUNT} records (limit ${budgetMs}ms)`,
  );
}

function assertMissesSpoiledRecord(label, errors) {
  const needle = spoiledValue(LARGE_COUNT);
  assert.ok(
    errors.some((error) => String(error).includes(needle)),
    `${label} accepted a ledger whose last record ${needle} was removed: ${errors.slice(0, 3).join(" | ")}`,
  );
}

describe("ledger record matching stays proportional to the record count", { concurrency: false }, () => {
  test("record boundary matching finishes an indexed pass, with and without the line prefix", () => {
    for (const requirePrefix of [true, false]) {
      const mode = requirePrefix ? "prefixed" : "unprefixed";
      const smallStarted = performance.now();
      const small = evaluateRecordBoundaries(ledger(SMALL_COUNT), recordIdentities(SMALL_COUNT), { requirePrefix });
      const smallMs = elapsedMs(smallStarted);
      const largeStarted = performance.now();
      const large = evaluateRecordBoundaries(ledger(LARGE_COUNT), recordIdentities(LARGE_COUNT), { requirePrefix });
      const largeMs = elapsedMs(largeStarted);
      const spoiledStarted = performance.now();
      const spoiled = evaluateRecordBoundaries(ledger(LARGE_COUNT, { spoil: true }), recordIdentities(LARGE_COUNT), {
        requirePrefix,
      });
      const spoiledMs = elapsedMs(spoiledStarted);

      assert.equal(small.ok, true, mode);
      assert.equal(large.ok, true, mode);
      assert.equal(large.assigned.length, LARGE_COUNT, mode);
      assert.equal(spoiled.ok, false, mode);
      assertMissesSpoiledRecord(mode, spoiled.errors);
      assertCost(`${mode} record matching`, smallMs, largeMs, MATCH_BUDGET_MS);
      assert.ok(spoiledMs < MATCH_BUDGET_MS, `${mode} rejection took ${spoiledMs.toFixed(0)}ms`);
    }
  });

  test("semantic property evaluation matches preserveRecords without a cubic rescan", () => {
    const propertiesFor = (count) => ({ preserveRecords: recordIdentities(count) });
    const smallText = ledger(SMALL_COUNT);
    const largeText = ledger(LARGE_COUNT);
    const smallStarted = performance.now();
    const small = evaluateSemanticProperties(smallText, smallText, propertiesFor(SMALL_COUNT));
    const smallMs = elapsedMs(smallStarted);
    const largeStarted = performance.now();
    const large = evaluateSemanticProperties(largeText, largeText, propertiesFor(LARGE_COUNT));
    const largeMs = elapsedMs(largeStarted);
    const spoiledStarted = performance.now();
    const spoiled = evaluateSemanticProperties(largeText, ledger(LARGE_COUNT, { spoil: true }), propertiesFor(LARGE_COUNT));
    const spoiledMs = elapsedMs(spoiledStarted);

    assert.equal(small.checks.records, true);
    assert.equal(large.checks.records, true);
    assert.equal(large.ok, true);
    assert.equal(spoiled.checks.records, false);
    assertMissesSpoiledRecord("semantic records", spoiled.errors);
    assertCost("semantic record evaluation", smallMs, largeMs, VERIFY_BUDGET_MS);
    assert.ok(spoiledMs < VERIFY_BUDGET_MS, `semantic rejection took ${spoiledMs.toFixed(0)}ms`);
  });

  test("structure preservation assigns each source record in one forward pass", () => {
    const smallSource = ledger(SMALL_COUNT);
    const largeSource = ledger(LARGE_COUNT);
    const smallStarted = performance.now();
    const small = checkRecordPreservation(smallSource, smallSource);
    const smallMs = elapsedMs(smallStarted);
    const largeStarted = performance.now();
    const large = checkRecordPreservation(largeSource, largeSource);
    const largeMs = elapsedMs(largeStarted);
    const spoiledStarted = performance.now();
    const spoiled = checkRecordPreservation(largeSource, ledger(LARGE_COUNT, { spoil: true }));
    const spoiledMs = elapsedMs(spoiledStarted);

    assert.equal(small.ok, true);
    assert.equal(small.recordsChecked, SMALL_COUNT);
    assert.equal(large.ok, true);
    assert.equal(large.recordsChecked, LARGE_COUNT);
    assert.equal(spoiled.ok, false);
    assertMissesSpoiledRecord(
      "preservation",
      spoiled.issues.map((issue) => issue.message),
    );
    assertCost("record preservation", smallMs, largeMs, VERIFY_BUDGET_MS);
    assert.ok(spoiledMs < VERIFY_BUDGET_MS, `preservation rejection took ${spoiledMs.toFixed(0)}ms`);
  });

  test("verify with structure preservation publishes a long ledger without a cubic stall", async () => {
    const smallSource = ledger(SMALL_COUNT, { list: true });
    const largeSource = ledger(LARGE_COUNT, { list: true });
    const small = await verifyMarkdown(smallSource, { integrityFromText: smallSource, preserveStructure: true });
    const large = await verifyMarkdown(largeSource, { integrityFromText: largeSource, preserveStructure: true });
    const spoiled = await verifyMarkdown(ledger(LARGE_COUNT, { list: true, spoil: true }), {
      integrityFromText: largeSource,
      preserveStructure: true,
    });

    assert.equal(small.ok, true);
    assert.equal(small.checks.records, true);
    assert.equal(large.ok, true);
    assert.equal(large.checks.records, true);
    assert.equal(spoiled.ok, false);
    assert.equal(spoiled.checks.records, false);
    assertMissesSpoiledRecord("verify preservation", spoiled.errors);
    assertCost("verify record preservation", small.timings.recordsMs, large.timings.recordsMs, VERIFY_BUDGET_MS);
    assert.ok(spoiled.timings.recordsMs < VERIFY_BUDGET_MS, `verify rejection records took ${spoiled.timings.recordsMs}ms`);
  });

  test("declared record-run invariants use the same bounded matching", async () => {
    const declarationFor = (text, count) => ({
      version: 1,
      sourceSha256: hashText(text),
      preserve: {
        headings: ["Sources"],
        recordRuns: [{ id: "sources", section: "Sources", count }],
        ordinalRuns: [],
      },
      require: { headings: [] },
    });
    const smallSource = ledger(SMALL_COUNT, { list: true });
    const largeSource = ledger(LARGE_COUNT, { list: true });
    const small = await verifyMarkdown(smallSource, {
      integrityFromText: smallSource,
      invariants: declarationFor(smallSource, SMALL_COUNT),
    });
    const large = await verifyMarkdown(largeSource, {
      integrityFromText: largeSource,
      invariants: declarationFor(largeSource, LARGE_COUNT),
    });
    const spoiled = await verifyMarkdown(ledger(LARGE_COUNT, { list: true, spoil: true }), {
      integrityFromText: largeSource,
      invariants: declarationFor(largeSource, LARGE_COUNT),
    });

    assert.equal(small.checks.invariants, true);
    assert.equal(large.ok, true);
    assert.equal(large.checks.invariants, true);
    assert.equal(spoiled.checks.invariants, false);
    assertMissesSpoiledRecord("invariants", spoiled.errors);
    assertCost("invariant record matching", small.timings.invariantsMs, large.timings.invariantsMs, VERIFY_BUDGET_MS);
    assert.ok(spoiled.timings.invariantsMs < VERIFY_BUDGET_MS, `invariant rejection took ${spoiled.timings.invariantsMs}ms`);
  });

  test("the verify CLI preserves a long ledger within the same bound", async () => {
    const directory = await mkdtemp(join(tmpdir(), "wolfmarkdown-record-cost-"));
    try {
      const run = (count, { spoil = false } = {}) => {
        const source = ledger(count, { list: true });
        const candidate = ledger(count, { list: true, spoil });
        const sourcePath = join(directory, `source-${count}${spoil ? "-spoiled" : ""}.md`);
        const candidatePath = join(directory, `candidate-${count}${spoil ? "-spoiled" : ""}.md`);
        return writeFile(sourcePath, source).then(() => writeFile(candidatePath, candidate)).then(() => {
          let exitCode = 0;
          let stdout = "";
          try {
            stdout = execFileSync(
              process.execPath,
              [verifyScript, candidatePath, "--integrity-from", sourcePath, "--preserve-structure", "--json"],
              { encoding: "utf8" },
            );
          } catch (error) {
            exitCode = error.status;
            stdout = error.stdout ?? "";
          }
          return { exitCode, receipt: JSON.parse(stdout) };
        });
      };

      const small = await run(SMALL_COUNT);
      const large = await run(LARGE_COUNT);
      const spoiled = await run(LARGE_COUNT, { spoil: true });

      assert.equal(small.exitCode, 0);
      assert.equal(small.receipt.ok, true);
      assert.equal(small.receipt.checks.records, "pass");
      assert.equal(large.exitCode, 0);
      assert.equal(large.receipt.ok, true);
      assert.equal(large.receipt.checks.records, "pass");
      assert.equal(spoiled.exitCode, 1);
      assert.equal(spoiled.receipt.checks.records, "fail");
      assertMissesSpoiledRecord(
        "verify CLI",
        spoiled.receipt.errors,
      );
      assertCost(
        "verify CLI record preservation",
        small.receipt.timings.recordsMs,
        large.receipt.timings.recordsMs,
        VERIFY_BUDGET_MS,
      );
      assert.ok(
        spoiled.receipt.timings.recordsMs < VERIFY_BUDGET_MS,
        `verify CLI rejection records took ${spoiled.receipt.timings.recordsMs}ms`,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
