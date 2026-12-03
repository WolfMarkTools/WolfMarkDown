// Spec for the structure-preservation cost bug.
//
// These tests fail while ordered-list correspondence or record-boundary
// matching still walks every item against every other item. They pass when each
// run either finishes in linear time or stops with a limit error before that
// walk. A few hundred ordered items, and a short record run, must still be
// compared exactly: disabling the check or capping below ordinary documents
// does not pass.
//
// Run:
//   node --test --test-concurrency=1 wolfmarkdown/tests/preservation-cost.test.mjs
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { describe, test } from "node:test";
import { checkInvariants, parseInvariants } from "../lib/invariants.mjs";
import { checkOrdinalPreservation, checkRecordPreservation, extractOrdinalRuns } from "../lib/preservation.mjs";
import { hashText } from "../lib/report.mjs";
import { verifyMarkdown } from "../lib/validate.mjs";

const ORDINARY_ORDINAL_ITEMS = 400;
const SMALL_ORDINAL_ITEMS = 10_000;
const LARGE_ORDINAL_ITEMS = 20_000;
const ORDINARY_RECORD_ITEMS = 12;
const SMALL_RECORD_ITEMS = 2_000;
const LARGE_RECORD_ITEMS = 4_000;
// Doubling a linear scan stays near 2×. The nested walks measured here are
// about 4× (ordered items) and above 6× (records). 3.25 rejects those
// without treating parse overhead as a failure of a linear replacement.
const MAX_GROWTH = 3.25;
const LIMIT_TEXT = /limit|too many|exceed|maximum|no more than|at most|capped|longer than \d|more than \d/iu;

function orderedDocument(count, { reverse = false } = {}) {
  const lines = ["# Rankings", ""];
  for (let index = 0; index < count; index += 1) {
    const id = reverse ? count - 1 - index : index;
    lines.push(`${index + 1}. item${id}`);
  }
  lines.push("");
  return lines.join("\n");
}

function recordDocument(count) {
  const lines = ["# Sources", ""];
  for (let index = 0; index < count; index += 1) {
    lines.push(`- [${(index % 999) + 1}] https://example.com/r${index}`);
  }
  lines.push("");
  return lines.join("\n");
}

function messagesOf(result) {
  const parts = [];
  for (const issue of result?.issues ?? []) parts.push(String(issue?.message ?? ""));
  for (const warning of result?.warnings ?? []) parts.push(String(warning?.message ?? ""));
  for (const error of result?.errors ?? []) parts.push(String(error));
  return parts.join("\n");
}

async function timeCall(fn) {
  const start = performance.now();
  try {
    const result = await fn();
    return { ms: performance.now() - start, result, error: null };
  } catch (error) {
    return { ms: performance.now() - start, result: null, error };
  }
}

function interpret(outcome) {
  if (outcome.error) {
    const message = String(outcome.error.message ?? outcome.error);
    assert.match(message, LIMIT_TEXT, `rejection was not a limit error: ${message}`);
    return { kind: "limited", ms: outcome.ms, result: null };
  }
  if (LIMIT_TEXT.test(messagesOf(outcome.result))) {
    assert.equal(outcome.result.ok, false, messagesOf(outcome.result));
    return { kind: "limited", ms: outcome.ms, result: outcome.result };
  }
  return { kind: "compared", ms: outcome.ms, result: outcome.result };
}

function phaseMillis(outcome, phase) {
  if (outcome.error) return outcome.ms;
  const timed = outcome.result?.timings?.[phase];
  return typeof timed === "number" ? timed : outcome.ms;
}

function assertScalesLinearly(smallMs, largeMs, label) {
  assert.ok(Number.isFinite(smallMs) && smallMs > 0, `${label} small sample did not run`);
  assert.ok(Number.isFinite(largeMs) && largeMs >= 0, `${label} large sample did not run`);
  const ratio = largeMs / smallMs;
  assert.ok(
    ratio < MAX_GROWTH,
    `${label}: doubling the run took ${ratio.toFixed(2)}× (${Math.round(smallMs)}ms → ${Math.round(largeMs)}ms). ` +
      `Match identical anchors with a linear scan, or fail with a limit error before the nested walk.`,
  );
}

function ordinalDeclaration(text, count) {
  const parsed = parseInvariants(JSON.stringify({
    version: 1,
    sourceSha256: hashText(text),
    preserve: { ordinalRuns: [{ section: "Rankings", start: 1, end: count }] },
  }));
  assert.equal(parsed.ok, true, (parsed.errors ?? []).join("\n"));
  return parsed.declaration;
}

function recordDeclaration(text, count) {
  const parsed = parseInvariants(JSON.stringify({
    version: 1,
    sourceSha256: hashText(text),
    preserve: { recordRuns: [{ section: "Sources", count }] },
  }));
  assert.equal(parsed.ok, true, (parsed.errors ?? []).join("\n"));
  return parsed.declaration;
}

describe("structure preservation comparison cost", { concurrency: 1 }, () => {
  test("a few hundred ordered items are still preserved exactly", async () => {
    const text = orderedDocument(ORDINARY_ORDINAL_ITEMS);
    const direct = interpret(await timeCall(() => checkOrdinalPreservation(text, text)));
    assert.equal(direct.kind, "compared");
    assert.equal(direct.result.ok, true, messagesOf(direct.result));
    assert.equal(direct.result.itemsChecked, ORDINARY_ORDINAL_ITEMS);
    const verified = interpret(await timeCall(() => verifyMarkdown(text, {
      integrityFromText: text,
      preserveStructure: true,
    })));
    assert.equal(verified.kind, "compared");
    assert.equal(verified.result.checks.ordinals, true, messagesOf(verified.result));
    assert.equal(verified.result.ok, true, messagesOf(verified.result));
  });

  test("identical ordered lists do not compare quadratically", async () => {
    const smallText = orderedDocument(SMALL_ORDINAL_ITEMS);
    const largeText = orderedDocument(LARGE_ORDINAL_ITEMS);
    extractOrdinalRuns(smallText);
    extractOrdinalRuns(largeText);
    const small = interpret(await timeCall(() => checkOrdinalPreservation(smallText, smallText)));
    const large = interpret(await timeCall(() => checkOrdinalPreservation(largeText, largeText)));
    assertScalesLinearly(small.ms, large.ms, "checkOrdinalPreservation identical anchors");
    for (const [sample, count] of [[small, SMALL_ORDINAL_ITEMS], [large, LARGE_ORDINAL_ITEMS]]) {
      if (sample.kind === "limited") continue;
      assert.equal(sample.result.ok, true, messagesOf(sample.result));
      assert.equal(sample.result.itemsChecked, count);
    }
  });

  test("reordered ordered lists do not compare quadratically", async () => {
    const smallSource = orderedDocument(SMALL_ORDINAL_ITEMS);
    const largeSource = orderedDocument(LARGE_ORDINAL_ITEMS);
    const smallCandidate = orderedDocument(SMALL_ORDINAL_ITEMS, { reverse: true });
    const largeCandidate = orderedDocument(LARGE_ORDINAL_ITEMS, { reverse: true });
    extractOrdinalRuns(smallSource);
    extractOrdinalRuns(largeSource);
    const small = interpret(await timeCall(() => checkOrdinalPreservation(smallSource, smallCandidate)));
    const large = interpret(await timeCall(() => checkOrdinalPreservation(largeSource, largeCandidate)));
    assertScalesLinearly(small.ms, large.ms, "checkOrdinalPreservation reordered anchors");
  });

  test("verifyMarkdown bounds ordered-list preservation", async () => {
    const smallText = orderedDocument(SMALL_ORDINAL_ITEMS);
    const largeText = orderedDocument(LARGE_ORDINAL_ITEMS);
    const small = interpret(await timeCall(() => verifyMarkdown(smallText, {
      integrityFromText: smallText,
      preserveStructure: true,
    })));
    const large = interpret(await timeCall(() => verifyMarkdown(largeText, {
      integrityFromText: largeText,
      preserveStructure: true,
    })));
    assertScalesLinearly(
      phaseMillis(small, "ordinalsMs"),
      phaseMillis(large, "ordinalsMs"),
      "verifyMarkdown preserve-structure ordinals",
    );
    for (const sample of [small, large]) {
      if (sample.kind === "limited") continue;
      assert.equal(sample.result.checks.ordinals, true, messagesOf(sample.result));
    }
  });

  test("declared ordinal invariants do not compare quadratically", async () => {
    const smallText = orderedDocument(SMALL_ORDINAL_ITEMS);
    const largeText = orderedDocument(LARGE_ORDINAL_ITEMS);
    const smallDeclaration = ordinalDeclaration(smallText, SMALL_ORDINAL_ITEMS);
    const largeDeclaration = ordinalDeclaration(largeText, LARGE_ORDINAL_ITEMS);
    const small = interpret(await timeCall(() => checkInvariants({
      declaration: smallDeclaration,
      sourceText: smallText,
      candidateText: smallText,
    })));
    const large = interpret(await timeCall(() => checkInvariants({
      declaration: largeDeclaration,
      sourceText: largeText,
      candidateText: largeText,
    })));
    assertScalesLinearly(small.ms, large.ms, "checkInvariants ordinal run");
    for (const sample of [small, large]) {
      if (sample.kind === "limited") continue;
      assert.equal(sample.result.ok, true, messagesOf(sample.result));
    }
  });

  test("a short record run is still preserved exactly", async () => {
    const text = recordDocument(ORDINARY_RECORD_ITEMS);
    const direct = interpret(await timeCall(() => checkRecordPreservation(text, text)));
    assert.equal(direct.kind, "compared");
    assert.equal(direct.result.ok, true, messagesOf(direct.result));
    assert.equal(direct.result.recordsChecked, ORDINARY_RECORD_ITEMS);
    const verified = interpret(await timeCall(() => verifyMarkdown(text, {
      integrityFromText: text,
      preserveStructure: true,
    })));
    assert.equal(verified.kind, "compared");
    assert.equal(verified.result.checks.records, true, messagesOf(verified.result));
    assert.equal(verified.result.ok, true, messagesOf(verified.result));
  });

  test("record runs do not compare superlinearly", async () => {
    const smallText = recordDocument(SMALL_RECORD_ITEMS);
    const largeText = recordDocument(LARGE_RECORD_ITEMS);
    const small = interpret(await timeCall(() => checkRecordPreservation(smallText, smallText)));
    const large = interpret(await timeCall(() => checkRecordPreservation(largeText, largeText)));
    assertScalesLinearly(small.ms, large.ms, "checkRecordPreservation");
    for (const [sample, count] of [[small, SMALL_RECORD_ITEMS], [large, LARGE_RECORD_ITEMS]]) {
      if (sample.kind === "limited") continue;
      assert.equal(sample.result.ok, true, messagesOf(sample.result));
      assert.equal(sample.result.recordsChecked, count);
    }
  });

  test("verifyMarkdown bounds record preservation", async () => {
    const smallText = recordDocument(SMALL_RECORD_ITEMS);
    const largeText = recordDocument(LARGE_RECORD_ITEMS);
    const small = interpret(await timeCall(() => verifyMarkdown(smallText, {
      integrityFromText: smallText,
      preserveStructure: true,
    })));
    const large = interpret(await timeCall(() => verifyMarkdown(largeText, {
      integrityFromText: largeText,
      preserveStructure: true,
    })));
    assertScalesLinearly(
      phaseMillis(small, "recordsMs"),
      phaseMillis(large, "recordsMs"),
      "verifyMarkdown preserve-structure records",
    );
    for (const sample of [small, large]) {
      if (sample.kind === "limited") continue;
      assert.equal(sample.result.checks.records, true, messagesOf(sample.result));
    }
  });

  test("declared record invariants do not compare superlinearly", async () => {
    const smallText = recordDocument(SMALL_RECORD_ITEMS);
    const largeText = recordDocument(LARGE_RECORD_ITEMS);
    const smallDeclaration = recordDeclaration(smallText, SMALL_RECORD_ITEMS);
    const largeDeclaration = recordDeclaration(largeText, LARGE_RECORD_ITEMS);
    const small = interpret(await timeCall(() => checkInvariants({
      declaration: smallDeclaration,
      sourceText: smallText,
      candidateText: smallText,
    })));
    const large = interpret(await timeCall(() => checkInvariants({
      declaration: largeDeclaration,
      sourceText: largeText,
      candidateText: largeText,
    })));
    assertScalesLinearly(small.ms, large.ms, "checkInvariants record run");
    for (const sample of [small, large]) {
      if (sample.kind === "limited") continue;
      assert.equal(sample.result.ok, true, messagesOf(sample.result));
    }
  });
});
