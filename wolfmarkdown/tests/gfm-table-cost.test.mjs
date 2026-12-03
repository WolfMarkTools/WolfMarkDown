import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { visit } from "unist-util-visit";
import { lint as markdownlintSync } from "markdownlint/sync";
import { formatMarkdown } from "../lib/format.mjs";
import { loadMarkdownlintConfig } from "../lib/paths.mjs";
import { parseMarkdown } from "../lib/parse.mjs";
import { previewDocuments } from "../lib/preview.mjs";
import { verifyMarkdown } from "../lib/validate.mjs";
import { skillRoot } from "./helpers.mjs";

// Prettier 3.9.9 bundles micromark-extension-gfm-table 2.1.1. Resolving a
// GFM table scans an edit list that grows with the row count, so CPU time
// scales with the square of the rows. These tests fail while that cost is
// still on a path WolfMarkDown runs, and pass once each path is no longer
// quadratic. A result that drops the table, or returns without formatting
// or parsing it, does not satisfy them.
//
// Doubling the row count multiplies time by about 3.5 to 6 on prettier
// 3.9.9 and micromark-extension-gfm-table 2.1.1, and by about 2 to 2.5 once
// EditMap lookup is constant-time (prettier 3.9.10, micromark-extension-gfm-table
// 2.1.2). 3 sits between those ratios.
//
// Measured directly here:
// - formatMarkdown (lib/format.mjs, scripts/format-markdown.mjs)
// - parseMarkdown (lib/parse.mjs)
// - markdownlint with config/markdownlint.json (lib/validate.mjs)
// - verifyMarkdown, which formats twice (lib/validate.mjs, scripts/verify-markdown.mjs)
// - previewDocuments and verify --preview (lib/preview.mjs)
//
// Not given their own timer, because they call parseMarkdown and do not
// run a second table editor: documentScaffold (scripts/scaffold-markdown.mjs),
// integrity token extraction, invariant checks, preservation checks, and
// semantic evaluation.

const MAX_DOUBLING_RATIO = 3;

function gfmTable(rows) {
  const lines = ["| col | val |", "| --- | --- |"];
  for (let index = 0; index < rows; index += 1) lines.push(`| r${index} | v |`);
  return `${lines.join("\n")}\n`;
}

function tableRowCount(tree) {
  let rows = 0;
  visit(tree, "tableRow", () => {
    rows += 1;
  });
  return rows;
}

async function elapsed(work) {
  const started = performance.now();
  const value = await work();
  return { ms: performance.now() - started, value };
}

async function doublingRatio(rows, work) {
  const small = gfmTable(rows);
  const large = gfmTable(rows * 2);
  await work(small);
  const first = await elapsed(() => work(small));
  const second = await elapsed(() => work(large));
  return { small, large, first, second, ratio: second.ms / first.ms };
}

function assertSubquadratic(label, sample) {
  assert.ok(
    sample.ratio < MAX_DOUBLING_RATIO,
    `${label} doubled rows in ${sample.ratio.toFixed(2)}x ` +
      `(${sample.first.ms.toFixed(0)} ms -> ${sample.second.ms.toFixed(0)} ms), ` +
      `above the ${MAX_DOUBLING_RATIO}x limit`,
  );
}

function runScript(args, input) {
  return spawnSync(process.execPath, args, {
    cwd: skillRoot,
    encoding: "utf8",
    input,
    maxBuffer: 32 * 1024 * 1024,
  });
}

describe("GFM table formatting cost", { concurrency: 1 }, () => {
  test("formatMarkdown stays sub-quadratic and still aligns the table", async () => {
    const sample = await doublingRatio(2000, (text) => formatMarkdown(text));
    const formattedLine = sample.second.value.split("\n").find((line) => line.startsWith("| r0 "));
    assert.notEqual(sample.second.value, sample.large);
    assert.equal(formattedLine !== "| r0 | v |", true);
    assert.match(sample.second.value, /\| r3999 \|/);
    assertSubquadratic("formatMarkdown", sample);
  });

  test("parseMarkdown stays sub-quadratic and still returns every row", async () => {
    const sample = await doublingRatio(2000, (text) => parseMarkdown(text));
    assert.equal(tableRowCount(sample.second.value.tree), 4001);
    assertSubquadratic("parseMarkdown", sample);
  });

  test("markdownlint on the product config stays sub-quadratic and still parses the table", async () => {
    const config = loadMarkdownlintConfig();
    const sample = await doublingRatio(2000, (text) =>
      markdownlintSync({
        strings: { document: `intro\n${text}` },
        config,
        resultVersion: 3,
      }),
    );
    const rules = (sample.second.value.document ?? []).map((item) => item.ruleNames[0]);
    assert.ok(rules.includes("MD058"), `expected MD058 from the micromark parser, got ${rules.join(",") || "none"}`);
    assertSubquadratic("markdownlint", sample);
  });

  test("verifyMarkdown stays sub-quadratic across both format passes", async () => {
    const sample = await doublingRatio(1000, (text) => verifyMarkdown(text));
    assert.equal(sample.second.value.checks.parse, true);
    assert.equal(sample.second.value.checks.prettier, false);
    assert.equal(sample.second.value.checks.idempotence, true);
    assertSubquadratic("verifyMarkdown", sample);
  });

  test("previewDocuments stays sub-quadratic and still formats the source", async () => {
    const sample = await doublingRatio(1000, (text) => previewDocuments(text, text));
    assert.equal(sample.second.value.structure.tables.source, 1);
    assert.equal(sample.second.value.unchanged, true);
    assert.equal(sample.second.value.formattingOnly, false);
    assertSubquadratic("previewDocuments", sample);
  });

  test("format-markdown.mjs stays sub-quadratic on a file an attacker can supply", async () => {
    const directory = await mkdtemp(join(tmpdir(), "wolfmarkdown-table-cost-"));
    try {
      const sample = await doublingRatio(2000, async (text) => {
        const file = join(directory, `table-${text.length}.md`);
        await writeFile(file, text);
        const ran = runScript([join(skillRoot, "scripts", "format-markdown.mjs"), file, "--stdout"]);
        assert.equal(ran.status, 0, ran.stderr);
        return ran.stdout;
      });
      assert.match(sample.second.value, /\| r3999 \|/);
      assert.notEqual(sample.second.value, sample.large);
      assertSubquadratic("format-markdown.mjs", sample);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("verify-markdown.mjs stays sub-quadratic", async () => {
    const directory = await mkdtemp(join(tmpdir(), "wolfmarkdown-table-cost-"));
    try {
      const verify = await doublingRatio(2000, async (text) => {
        const file = join(directory, `verify-${text.length}.md`);
        await writeFile(file, text);
        const ran = runScript([join(skillRoot, "scripts", "verify-markdown.mjs"), file, "--json"]);
        assert.notEqual(ran.status, null, ran.stderr);
        const receipt = JSON.parse(ran.stdout);
        assert.equal(receipt.checks.parse, "pass");
        assert.equal(receipt.checks.prettier, "fail");
        return receipt;
      });
      assertSubquadratic("verify-markdown.mjs", verify);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("verify-markdown.mjs --preview stays sub-quadratic", async () => {
    const directory = await mkdtemp(join(tmpdir(), "wolfmarkdown-table-cost-"));
    try {
      const preview = await doublingRatio(1000, async (text) => {
        const file = join(directory, `preview-${text.length}.md`);
        await writeFile(file, text);
        const ran = runScript([
          join(skillRoot, "scripts", "verify-markdown.mjs"),
          file,
          "--json",
          "--preview",
        ]);
        assert.notEqual(ran.status, null, ran.stderr);
        const receipt = JSON.parse(ran.stdout);
        assert.equal(receipt.preview.structure.tables.source, 1);
        return receipt;
      });
      assertSubquadratic("verify-markdown.mjs --preview", preview);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
