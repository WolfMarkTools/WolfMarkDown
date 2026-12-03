import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { parseMarkdown } from "../lib/parse.mjs";
import { documentScaffold } from "../lib/scaffold.mjs";
import { verifyMarkdown } from "../lib/validate.mjs";

// A valid GFM table. micromark-extension-gfm-table 2.1.1 scans its edit list
// on every cell boundary, so doubling the body rows multiplies CPU time by
// about four. 2.1.2 looks edits up in constant time, so the same doubling
// stays near linear. These bounds fail on 2.1.1 and pass on 2.1.2.
const SMALL_ROWS = 1000;
const LARGE_ROWS = 2000;
const MAX_GROWTH = 3.2;

function gfmTable(rows) {
  const body = Array.from({ length: rows }, (_, row) => `| r${row}c0 | r${row}c1 | r${row}c2 |`);
  return `| H0 | H1 | H2 |\n| --- | --- | --- |\n${body.join("\n")}\n`;
}

function median(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

function assertSubquadratic(label, smallMs, largeMs) {
  assert.ok(smallMs > 0, `${label}: small sample was ${smallMs}ms`);
  const ratio = largeMs / smallMs;
  assert.ok(
    ratio < MAX_GROWTH,
    `${label}: doubling body rows from ${SMALL_ROWS} to ${LARGE_ROWS} took ${smallMs.toFixed(0)}ms then ${largeMs.toFixed(0)}ms (${ratio.toFixed(2)}x). Expected under ${MAX_GROWTH}x.`,
  );
}

function sample(fn, count) {
  const samples = [];
  for (let index = 0; index < count; index += 1) {
    const started = performance.now();
    fn();
    samples.push(performance.now() - started);
  }
  return median(samples);
}

const smallTable = gfmTable(SMALL_ROWS);
const largeTable = gfmTable(LARGE_ROWS);

test("parseMarkdown stays subquadratic as a GFM table doubles in rows", () => {
  const parsed = parseMarkdown(largeTable);
  assert.equal(
    parsed.tree.children.some((node) => node.type === "table"),
    true,
  );
  parseMarkdown(smallTable);
  const smallMs = sample(() => parseMarkdown(smallTable), 3);
  const largeMs = sample(() => parseMarkdown(largeTable), 3);
  assertSubquadratic("parseMarkdown", smallMs, largeMs);
});

test("verifyMarkdown parse and markdownlint stay subquadratic on a GFM table", async () => {
  const warmup = await verifyMarkdown(smallTable);
  assert.equal(warmup.checks.parse, true, warmup.errors.join("\n"));
  assert.equal(warmup.checks.markdownlint, true, warmup.errors.join("\n"));

  const small = [];
  const large = [];
  for (let index = 0; index < 2; index += 1) {
    small.push(await verifyMarkdown(smallTable));
    large.push(await verifyMarkdown(largeTable));
  }
  assertSubquadratic(
    "verifyMarkdown parse",
    median(small.map((result) => result.timings.parseMs)),
    median(large.map((result) => result.timings.parseMs)),
  );
  assertSubquadratic(
    "verifyMarkdown markdownlint",
    median(small.map((result) => result.timings.markdownlintMs)),
    median(large.map((result) => result.timings.markdownlintMs)),
  );
});

test("documentScaffold stays subquadratic as a GFM table doubles in rows", () => {
  const scaffold = documentScaffold(largeTable);
  assert.equal(scaffold.gfmTables, 1);
  documentScaffold(smallTable);
  const smallMs = sample(() => documentScaffold(smallTable), 2);
  const largeMs = sample(() => documentScaffold(largeTable), 2);
  assertSubquadratic("documentScaffold", smallMs, largeMs);
});
