import { visit } from "unist-util-visit";
import { compareTokens, extractTokens } from "./integrity.mjs";
import { parseMarkdown } from "./parse.mjs";

function nodeText(node) {
  if (typeof node.value === "string") return node.value;
  return (node.children ?? []).map(nodeText).join("");
}

function collectStructures(candidateText) {
  const { tree } = parseMarkdown(candidateText);
  const headings = [];
  const tables = [];
  visit(tree, (node) => {
    if (node.type === "heading") headings.push(nodeText(node));
    if (node.type === "table") tables.push(nodeText(node));
  });
  return { headings, tables };
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function tokenPattern(token) {
  return new RegExp(`(?<![\\w.-])${escapeRegExp(token)}(?![\\w.-])`, "u");
}

function nonEmptyLines(text) {
  return text.split(/\r?\n/u).flatMap((line, index) => {
    const trimmed = line.trim();
    if (!trimmed) return [];
    return [{ text: trimmed, lineNumber: index + 1 }];
  });
}

function recordTokens(record) {
  return (Array.isArray(record) ? record : [record]).map((token) => String(token)).filter(Boolean);
}

// Upper bound on candidate lines tested against records in one evaluation.
// Records that survive in order are each matched on the first line tested;
// an evaluation that would exceed the bound fails with a limit error
// instead of stalling verification.
export const MAX_RECORD_LINE_CHECKS = 1_000_000;

const LEADING_WORD = /^\S*/u;
const BULLET = /^[-*+] /u;

// The lines a prefixed record can match, keyed by the first word at each
// offset the prefix may start from (the line start, or after a bullet).
function indexByLeadingWord(lines) {
  const index = new Map();
  const add = (key, line) => {
    if (!key) return;
    const bucket = index.get(key);
    if (bucket) bucket.push(line);
    else index.set(key, [line]);
  };
  for (const line of lines) {
    const first = line.text.match(LEADING_WORD)[0];
    add(first, line);
    if (BULLET.test(line.text)) {
      const afterBullet = line.text.slice(2).match(LEADING_WORD)[0];
      if (afterBullet !== first) add(afterBullet, line);
    }
  }
  return index;
}

// Skips lines already examined as assigned so each scan starts at the first
// line that can still match.
function createScan(lines) {
  const next = new Int32Array(lines.length + 1);
  for (let index = 0; index <= lines.length; index += 1) next[index] = index;
  const find = (start) => {
    let index = start;
    while (next[index] !== index) {
      next[index] = next[next[index]];
      index = next[index];
    }
    return index;
  };
  return { lines, find, remove: (index) => { next[index] = index + 1; } };
}

export function evaluateRecordBoundaries(
  candidateText,
  records = [],
  { requirePrefix = false, maxLineChecks = MAX_RECORD_LINE_CHECKS } = {},
) {
  const lines = nonEmptyLines(candidateText);
  const assigned = [];
  const assignedLines = new Set();
  const errors = [];
  const results = [];
  const allLines = createScan(lines);
  const scans = new Map();
  let leadingWordIndex = null;
  let lineChecks = 0;
  let limitExceeded = false;

  // A prefixed record whose first token has no whitespace is followed by
  // whitespace, so it can only match a line whose leading word (at the line
  // start or after a bullet) is exactly that token.
  const scanFor = (tokens) => {
    if (!requirePrefix || tokens.length < 2 || /\s/u.test(tokens[0])) return allLines;
    leadingWordIndex ??= indexByLeadingWord(lines);
    let scan = scans.get(tokens[0]);
    if (!scan) {
      scan = createScan(leadingWordIndex.get(tokens[0]) ?? []);
      scans.set(tokens[0], scan);
    }
    return scan;
  };

  for (const record of records) {
    const tokens = recordTokens(record);
    const label = tokens.join(" ");
    if (tokens.length === 0) {
      results.push({ label, line: null, error: null });
      continue;
    }
    const prefix = requirePrefix
      ? new RegExp(`^(?:[-*+] )?${tokens.map(escapeRegExp).join("\\s+")}(?![\\w.-])`, "u")
      : null;
    const patterns = tokens.map(tokenPattern);
    const scan = scanFor(tokens);
    let found = -1;
    let foundIndex = -1;
    for (let index = scan.find(0); index < scan.lines.length; index = scan.find(index + 1)) {
      const line = scan.lines[index];
      if (assignedLines.has(line.lineNumber)) {
        scan.remove(index);
        continue;
      }
      lineChecks += 1;
      if (lineChecks > maxLineChecks) {
        limitExceeded = true;
        break;
      }
      if (prefix && !prefix.test(line.text)) continue;
      if (patterns.every((pattern) => pattern.test(line.text))) {
        found = line.lineNumber;
        foundIndex = index;
        break;
      }
    }
    if (limitExceeded) {
      const error =
        `Record boundary comparison exceeded its limit of ${maxLineChecks} line checks before ${label} was matched; ` +
        "split very long record runs or reconcile the change deliberately.";
      errors.push(error);
      results.push({ label, line: null, error });
      break;
    }
    if (found === -1) {
      const error = `Record does not survive on its own line: ${label}`;
      errors.push(error);
      results.push({ label, line: null, error });
      continue;
    }
    if (assigned.length > 0 && found <= assigned.at(-1)) {
      const error = `Record order or association was lost: ${label}`;
      errors.push(error);
      results.push({ label, line: found, error });
      continue;
    }
    assigned.push(found);
    assignedLines.add(found);
    scan.remove(foundIndex);
    results.push({ label, line: found, error: null });
  }

  return { ok: errors.length === 0, assigned, errors, results, limitExceeded };
}

export function evaluateSemanticProperties(sourceText, candidateText, properties = {}) {
  const { headings, tables } = collectStructures(candidateText);
  const errors = [];
  const expectedHeadings = properties.headings ?? [];
  const preservedText = properties.preserve ?? [];
  const forbiddenTableText = properties.forbidTableText ?? [];
  const expectedRecords = properties.preserveRecords ?? [];

  for (const heading of expectedHeadings) {
    if (!headings.includes(heading)) errors.push(`Expected heading not found: ${heading}`);
  }

  if (properties.minTables != null && tables.length < properties.minTables) {
    errors.push(`Expected at least ${properties.minTables} GFM tables, found ${tables.length}.`);
  }
  if (properties.maxTables != null && tables.length > properties.maxTables) {
    errors.push(`Expected at most ${properties.maxTables} GFM tables, found ${tables.length}.`);
  }

  for (const text of preservedText) {
    if (!candidateText.includes(text)) errors.push(`Required source text missing: ${text}`);
  }

  for (const text of forbiddenTableText) {
    if (tables.some((table) => table.includes(text))) {
      errors.push(`Ambiguous text was promoted into a table: ${text}`);
    }
  }

  const records = evaluateRecordBoundaries(candidateText, expectedRecords);
  errors.push(...records.errors);

  const integrity = compareTokens(extractTokens(sourceText), extractTokens(candidateText));
  for (const token of integrity.missing) errors.push(`Protected token missing: ${token}`);

  return {
    ok: errors.length === 0,
    checks: {
      headings: expectedHeadings.every((heading) => headings.includes(heading)),
      tables:
        (properties.minTables == null || tables.length >= properties.minTables) &&
        (properties.maxTables == null || tables.length <= properties.maxTables),
      preservation: preservedText.every((text) => candidateText.includes(text)),
      records: records.ok,
      integrity: integrity.ok,
      ambiguity: !forbiddenTableText.some((text) => tables.some((table) => table.includes(text))),
    },
    evidence: { headings, tableCount: tables.length, recordLines: records.assigned },
    errors,
  };
}
