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

const WORD_CHAR = /[\w.-]/u;
const WORD_RUN = /[\w.-]+/gu;
const WHITESPACE = /\s/u;
const BULLET_PREFIX = /^[-*+] \S/u;

// A bounded token occurrence cannot start or end inside a run of [\w.-], so
// every maximal [\w.-] run of the token is also a maximal run of any line
// that contains it. Indexing lines by those runs narrows the candidates
// without changing which lines match.
function indexWordRuns(lines) {
  const index = new Map();
  lines.forEach((line, position) => {
    for (const [run] of line.text.matchAll(WORD_RUN)) {
      const postings = index.get(run);
      if (postings == null) index.set(run, [position]);
      else if (postings.at(-1) !== position) postings.push(position);
    }
  });
  return index;
}

// Prefixed records whose tokens contain no whitespace are found by walking a
// trie of their joined tokens from the start of each line, so the cost is
// linear in the candidate and record text however the records are shaped.
function matchPrefixedRecords(lines, keys) {
  const root = { children: new Map(), key: null };
  for (const key of keys) {
    let node = root;
    for (let index = 0; index < key.joined.length; index += 1) {
      const char = key.joined[index];
      let child = node.children.get(char);
      if (child == null) {
        child = { children: new Map(), key: null };
        node.children.set(char, child);
      }
      node = child;
    }
    node.key = key;
  }

  const walk = (text, position) => {
    let node = root;
    let index = 0;
    while (node != null) {
      if (node.key != null && (index === text.length || !WORD_CHAR.test(text[index]))) {
        if (node.key.matches.at(-1) !== position) node.key.matches.push(position);
      }
      if (index === text.length) return;
      if (WHITESPACE.test(text[index])) {
        while (index < text.length && WHITESPACE.test(text[index])) index += 1;
        node = node.children.get(" ");
      } else {
        node = node.children.get(text[index]);
        index += 1;
      }
    }
  };

  lines.forEach((line, position) => {
    walk(line.text, position);
    if (BULLET_PREFIX.test(line.text)) walk(line.text.slice(2), position);
  });
}

function matchRecordsByIndex(lines, keys, requirePrefix) {
  const runIndex = indexWordRuns(lines);
  const tokenPatterns = new Map();
  const tokenPattern = (token) => {
    let pattern = tokenPatterns.get(token);
    if (pattern == null) {
      pattern = new RegExp(`(?<![\\w.-])${escapeRegExp(token)}(?![\\w.-])`, "u");
      tokenPatterns.set(token, pattern);
    }
    return pattern;
  };

  for (const key of keys) {
    let candidates = null;
    for (const token of key.tokens) {
      for (const [run] of token.matchAll(WORD_RUN)) {
        const postings = runIndex.get(run) ?? [];
        if (candidates == null || postings.length < candidates.length) candidates = postings;
      }
    }
    const prefix = requirePrefix
      ? new RegExp(`^(?:[-*+] )?${key.tokens.map(escapeRegExp).join("\\s+")}(?![\\w.-])`, "u")
      : null;
    const patterns = key.tokens.map(tokenPattern);
    const test = (position) => {
      const { text } = lines[position];
      return (prefix == null || prefix.test(text)) && patterns.every((pattern) => pattern.test(text));
    };
    if (candidates == null) {
      for (let position = 0; position < lines.length; position += 1) {
        if (test(position)) key.matches.push(position);
      }
    } else {
      for (const position of candidates) {
        if (test(position)) key.matches.push(position);
      }
    }
  }
}

export function evaluateRecordBoundaries(candidateText, records = [], { requirePrefix = false } = {}) {
  const lines = nonEmptyLines(candidateText);
  const assigned = [];
  const claimed = new Set();
  const errors = [];
  const results = [];

  // Identical records share one key: its matching lines are computed once and
  // its cursor only moves past lines that later records have claimed.
  const keys = new Map();
  const recordKeys = records.map((record) => {
    const tokens = recordTokens(record);
    if (tokens.length === 0) return { tokens, key: null };
    const id = JSON.stringify(tokens);
    let key = keys.get(id);
    if (key == null) {
      key = { tokens, joined: tokens.join(" "), matches: [], cursor: 0 };
      keys.set(id, key);
    }
    return { tokens, key };
  });
  const trieKeys = [];
  const indexedKeys = [];
  for (const key of keys.values()) {
    if (requirePrefix && !key.tokens.some((token) => WHITESPACE.test(token))) trieKeys.push(key);
    else indexedKeys.push(key);
  }
  if (trieKeys.length > 0) matchPrefixedRecords(lines, trieKeys);
  if (indexedKeys.length > 0) matchRecordsByIndex(lines, indexedKeys, requirePrefix);

  for (const { tokens, key } of recordKeys) {
    const label = tokens.join(" ");
    if (key == null) {
      results.push({ label, line: null, error: null });
      continue;
    }
    while (key.cursor < key.matches.length && claimed.has(lines[key.matches[key.cursor]].lineNumber)) {
      key.cursor += 1;
    }
    const found = key.cursor < key.matches.length ? lines[key.matches[key.cursor]].lineNumber : -1;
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
    claimed.add(found);
    results.push({ label, line: found, error: null });
  }

  return { ok: errors.length === 0, assigned, errors, results };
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
