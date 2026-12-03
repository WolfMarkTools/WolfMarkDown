// Structure-preservation helpers: ordinal-run and record-run extraction and
// contextual comparison between an untouched source snapshot and a candidate.
//
// Ordinal runs are compared by item identity — an anchor derived from the
// item's own text — within the candidate list that best corresponds to the
// source list, so a matching number appearing in an unrelated sequence
// cannot satisfy preservation. Positions use effective rendered numbering
// (the list's start value plus the item index), which is insensitive to
// incidental notation such as marker punctuation, all-ones item numbering,
// or a printer normalising gaps in a sequential run.
//
// Record runs are ledger-style lines (a bracketed numeric label followed by
// a value, usually a URL). Each source record must survive on its own line,
// in order, in the candidate; fenced code, indented code and inline code are
// masked so they cannot satisfy or fabricate records.
//
// Checked only when structural preservation is requested; the untouched
// source snapshot is the baseline.
import { visit } from "unist-util-visit";
import { createIssue } from "./issues.mjs";
import { parseMarkdown } from "./parse.mjs";
import { evaluateRecordBoundaries } from "./semantic-eval.mjs";

const MAX_ANCHOR_WORDS = 5;
const TRAILING_PUNCT = /^[—–\-:;,·•.]+$/u;
const DASH_SPLIT = /\s+[—–]\s+/u;

export function plainText(node) {
  if (!node) return "";
  if (node.type === "text" || node.type === "inlineCode") return node.value ?? "";
  if (node.type === "image") return node.alt ?? "";
  if (!node.children) return "";
  return node.children.map((child) => plainText(child)).join("");
}

function collapseWhitespace(value) {
  return String(value ?? "").replace(/\s+/gu, " ").trim();
}

// A short, stable identity for a list item: its leading phrase up to an
// em-dash separator, otherwise its first few words, with trailing
// punctuation removed. Emphasis and whitespace changes do not affect it.
export function itemAnchor(text) {
  const collapsed = collapseWhitespace(text);
  if (!collapsed) return "";
  const base = collapsed.split(DASH_SPLIT)[0] || collapsed;
  const words = base.split(" ").filter(Boolean).slice(0, MAX_ANCHOR_WORDS);
  while (words.length > 1 && TRAILING_PUNCT.test(words[words.length - 1])) words.pop();
  return words.join(" ").replace(/[:;,]+$/u, "").trim();
}

export function normaliseHeading(text) {
  return collapseWhitespace(text)
    .toLowerCase()
    .replace(/^\d+(?:\.\d+)*[.)]?\s+/u, "");
}

function collectHeadings(tree) {
  const headings = [];
  visit(tree, "heading", (node) => {
    headings.push({
      depth: node.depth,
      text: collapseWhitespace(plainText(node)),
      offset: node.position?.start?.offset ?? null,
    });
  });
  return headings;
}

function contextFor(headings, offset) {
  const stack = [];
  for (const heading of headings) {
    if (offset == null || heading.offset == null || heading.offset > offset) break;
    while (stack.length > 0 && stack[stack.length - 1].depth >= heading.depth) stack.pop();
    stack.push(heading);
  }
  return stack.map((heading) => ({
    depth: heading.depth,
    text: heading.text,
    normalised: normaliseHeading(heading.text),
  }));
}

// Extract ordered-list runs with their item identities, effective positions
// and heading context. Runs with fewer than two identified items are
// ignored: a single ordered item carries no sequence to preserve.
export function extractOrdinalRuns(text) {
  return ordinalRunsOf(parseMarkdown(text).tree);
}

function ordinalRunsOf(tree) {
  const headings = collectHeadings(tree);
  const runs = [];
  visit(tree, "list", (node) => {
    if (!node.ordered || !node.children || node.children.length < 2) return;
    const start =
      typeof node.start === "number" && Number.isFinite(node.start) && node.start >= 0 ? node.start : 1;
    const items = [];
    node.children.forEach((item, index) => {
      const anchor = itemAnchor(plainText(item));
      if (anchor) items.push({ anchor, position: start + index });
    });
    if (items.length < 2) return;
    runs.push({
      start,
      count: items.length,
      items,
      context: contextFor(headings, node.position?.start?.offset ?? null),
      line: node.position?.start?.line ?? null,
    });
  });
  return runs;
}

// The correspondence key is the run's complete normalised heading ancestry:
// two subsections sharing a name under different parents are different
// contexts, not one shared pool.
function headingPathKey(run) {
  return run.context.map((entry) => entry.normalised).join("\u0000");
}

// Every heading ancestry chain present in a document, used to decide whether
// a section still exists in the candidate.
function headingPathKeys(tree) {
  const paths = new Set();
  const stack = [];
  for (const heading of collectHeadings(tree)) {
    while (stack.length > 0 && stack[stack.length - 1].depth >= heading.depth) stack.pop();
    stack.push(heading);
    paths.add(stack.map((entry) => normaliseHeading(entry.text)).join("\u0000"));
  }
  return paths;
}

function nearestHeadingText(run) {
  return run.context.length > 0 ? run.context[run.context.length - 1].text : null;
}

function sectionLabel(run) {
  const heading = nearestHeadingText(run);
  return heading ? ` in section "${heading}"` : "";
}

// Upper bound on the anchor comparisons one ordinal preservation check may
// perform across all of its lists. Identical and lightly edited lists stay
// far below it at any length; a comparison that would exceed it fails the
// check with a limit issue instead of stalling verification.
export const MAX_ORDINAL_COMPARISON_WORK = 4_000_000;

function createWorkBudget(limit) {
  let remaining = limit;
  return {
    limit,
    spend(amount) {
      remaining -= amount;
      return remaining >= 0;
    },
  };
}

// Exact longest-common-subsequence length. The shared prefix and suffix are
// matched directly; the remaining middle uses Hunt–Szymanski (the longest
// strictly increasing run of matching right-hand positions), whose cost is
// the number of matching anchor pairs rather than the product of the list
// lengths. Returns null when that cost would exceed the budget.
function longestCommonSubsequenceLength(left, right, budget) {
  const shorter = Math.min(left.length, right.length);
  let prefix = 0;
  while (prefix < shorter && left[prefix] === right[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < shorter - prefix &&
    left[left.length - 1 - suffix] === right[right.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const leftEnd = left.length - suffix;
  const rightEnd = right.length - suffix;
  if (prefix === leftEnd || prefix === rightEnd) return prefix + suffix;

  if (!budget.spend(leftEnd - prefix + rightEnd - prefix)) return null;
  const positions = new Map();
  for (let j = prefix; j < rightEnd; j += 1) {
    const list = positions.get(right[j]);
    if (list) list.push(j);
    else positions.set(right[j], [j]);
  }
  let pairs = 0;
  for (let i = prefix; i < leftEnd; i += 1) pairs += positions.get(left[i])?.length ?? 0;
  if (!budget.spend(pairs)) return null;

  const tails = [];
  for (let i = prefix; i < leftEnd; i += 1) {
    const matches = positions.get(left[i]);
    if (!matches) continue;
    for (let k = matches.length - 1; k >= 0; k -= 1) {
      const position = matches[k];
      let low = 0;
      let high = tails.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (tails[middle] < position) low = middle + 1;
        else high = middle;
      }
      tails[low] = position;
    }
  }
  return prefix + suffix + tails.length;
}

// Unclaimed candidate runs grouped by heading path, in document order. A
// claimed run is unlinked so later lookups never revisit it.
function indexCandidateRuns(candidateRuns) {
  const groups = new Map();
  for (const run of candidateRuns) {
    const key = headingPathKey(run);
    let group = groups.get(key);
    if (!group) {
      group = { head: null, tail: null };
      groups.set(key, group);
    }
    const node = {
      run,
      anchors: run.items.map((item) => item.anchor),
      group,
      previous: group.tail,
      next: null,
    };
    if (group.tail) group.tail.next = node;
    else group.head = node;
    group.tail = node;
  }
  return groups;
}

function claimCandidate(node) {
  const { group } = node;
  if (node.previous) node.previous.next = node.next;
  else group.head = node.next;
  if (node.next) node.next.previous = node.previous;
  else group.tail = node.previous;
}

// Correspondence is restricted to candidate runs in the same heading
// context: a lookalike list in another section must not be able to satisfy
// a sequence whose own context cannot be confirmed. The earliest candidate
// with the highest score wins.
function bestCorrespondence(sourceRun, anchors, groups, budget) {
  const group = groups.get(headingPathKey(sourceRun));
  let best = null;
  for (let node = group?.head ?? null; node != null; node = node.next) {
    if (!budget.spend(1)) return { exceeded: true };
    if (best != null && Math.min(anchors.length, node.anchors.length) <= best.score) continue;
    const score = longestCommonSubsequenceLength(anchors, node.anchors, budget);
    if (score == null) return { exceeded: true };
    if (best == null || score > best.score) best = { run: node.run, node, score };
    if (score === anchors.length) break;
  }
  return best;
}

function anchorQueues(items) {
  const queues = new Map();
  items.forEach((item, index) => {
    const queue = queues.get(item.anchor);
    if (queue) queue.indices.push(index);
    else queues.set(item.anchor, { indices: [index], head: 0 });
  });
  return queues;
}

export function checkOrdinalPreservation(snapshotText, candidateText, options = {}) {
  const { section = null } = options;
  let sourceRuns = options.runs ?? extractOrdinalRuns(snapshotText);
  if (section != null) {
    const wanted = normaliseHeading(section);
    sourceRuns = sourceRuns.filter((run) =>
      run.context.some((entry) => entry.normalised === wanted),
    );
  }
  const { tree: candidateTree } = parseMarkdown(candidateText);
  const candidateRuns = ordinalRunsOf(candidateTree);
  const candidateHeadingPaths = headingPathKeys(candidateTree);
  const candidateAnchors = new Set();
  for (const candidate of candidateRuns) {
    for (const item of candidate.items) candidateAnchors.add(item.anchor);
  }
  const groups = indexCandidateRuns(candidateRuns);
  const budget = createWorkBudget(options.maxComparisonWork ?? MAX_ORDINAL_COMPARISON_WORK);
  const issues = [];
  const warnings = [];
  let itemsChecked = 0;
  let limitExceeded = false;

  for (const run of sourceRuns) {
    const anchors = run.items.map((item) => item.anchor);
    const best = bestCorrespondence(run, anchors, groups, budget);
    if (best?.exceeded) {
      limitExceeded = true;
      issues.push(
        createIssue(
          "ordinals",
          `Ordered list starting at line ${run.line} could not be compared: ordinal preservation exceeded its limit of ` +
            `${budget.limit} anchor comparisons. Split very long or heavily repeated ordered lists, or reconcile the change deliberately.`,
          { line: run.line },
        ),
      );
      break;
    }
    const threshold = Math.max(1, Math.ceil(run.count / 2));
    if (best == null || best.score < threshold) {
      const anywhere = anchors.some((anchor) => candidateAnchors.has(anchor));
      if (!anywhere) {
        issues.push(
          createIssue(
            "ordinals",
            `Ordered list starting at line ${run.line} is missing from the candidate (items: ${anchors
              .slice(0, 3)
              .join(", ")}). Ordered numbering must survive preservation checks.`,
            { line: run.line },
          ),
        );
      } else if (
        best == null &&
        run.context.length > 0 &&
        candidateHeadingPaths.has(headingPathKey(run))
      ) {
        issues.push(
          createIssue(
            "ordinals",
            `Ordered list starting at line ${run.line} no longer exists${sectionLabel(run)}; its items were found in a different ordered list instead. Its original sequence position must be preserved, or the change reconciled deliberately.`,
            { line: run.line },
          ),
        );
      } else {
        warnings.push({
          code: "ordinal-context-ambiguous",
          message:
            `Could not confirm the sequence context for the ordered list starting at line ${run.line} ` +
            `(items: ${anchors.slice(0, 3).join(", ")}). Report this ambiguity rather than treating the numbering as preserved.`,
          examples: anchors.slice(0, 3),
        });
      }
      continue;
    }

    // Each candidate list can correspond to at most one source sequence, so
    // a single surviving lookalike cannot satisfy two source runs.
    claimCandidate(best.node);

    // Item lookups are confined to the candidate list selected for this
    // source run; sibling lists in the same section must not combine to
    // complete a partial match. Each source item takes the earliest
    // unconsumed candidate item with the same anchor.
    const poolItems = best.run.items.map((item) => ({
      anchor: item.anchor,
      position: item.position,
      run: best.run,
    }));
    const queues = anchorQueues(poolItems);
    for (const sourceItem of run.items) {
      itemsChecked += 1;
      const queue = queues.get(sourceItem.anchor);
      const index = queue && queue.head < queue.indices.length ? queue.indices[queue.head] : -1;
      if (index === -1) {
        const elsewhere = candidateAnchors.has(sourceItem.anchor);
        if (elsewhere) {
          issues.push(
            createIssue(
              "ordinals",
              `Ordered item "${sourceItem.anchor}" expected at position ${sourceItem.position}${sectionLabel(run)} ` +
                "was found in a different ordered list instead; its original sequence position must be preserved.",
              { line: run.line },
            ),
          );
        } else {
          issues.push(
            createIssue(
              "ordinals",
              `Ordered item "${sourceItem.anchor}" was not found in any ordered list in the candidate; ` +
                `its position ${sourceItem.position}${sectionLabel(run)} cannot be preserved.`,
              { line: run.line },
            ),
          );
        }
        continue;
      }
      queue.head += 1;
      const found = poolItems[index];
      if (found.position !== sourceItem.position) {
        issues.push(
          createIssue(
            "ordinals",
            `Ordered item "${sourceItem.anchor}" is at position ${found.position} but was at position ` +
              `${sourceItem.position}${sectionLabel(run)}. Preserve the original numbering or reconcile the change deliberately.`,
            { line: found.run.line },
          ),
        );
      }
    }
  }

  return {
    ok: issues.length === 0,
    issues,
    warnings,
    runsChecked: sourceRuns.length,
    itemsChecked,
    limitExceeded,
  };
}

// --- Record runs ---------------------------------------------------------

const RECORD_PREFIX = /^ {0,3}(?:[-*+] )?\[(\d{1,3})\]\s+(\S.*)$/u;

// Mask parsed Markdown nodes across the complete document. Keep line breaks
// and UTF-16 offsets stable for diagnostics and lexical repairs. Parsing
// errors propagate; an incomplete lexical fallback must not enable a fix.
export function maskMarkdownNodes(text, types) {
  const ranges = [];
  const { tree } = parseMarkdown(text);
  visit(tree, types, (node) => {
    const start = node.position?.start?.offset ?? null;
    const end = node.position?.end?.offset ?? null;
    if (start != null && end != null && end > start) ranges.push([start, end]);
  });
  if (ranges.length === 0) return text;
  const chars = text.split("");
  for (const [start, end] of ranges) {
    for (let cursor = start; cursor < end; cursor += 1) {
      if (chars[cursor] !== "\n") chars[cursor] = " ";
    }
  }
  return chars.join("");
}

// Detect ledger-style record runs: three or more consecutive lines that
// begin with a bracketed numeric label outside fenced code, indented code
// and inline code. Each record keeps its label and the first token after it
// (usually the URL) as its identity.
export function detectRecordRuns(text) {
  const lines = maskForRecordMatching(text).split("\n");
  const runs = [];
  let current = [];
  const flush = () => {
    if (current.length >= 3) {
      runs.push({
        startLine: current[0].line,
        endLine: current[current.length - 1].line,
        count: current.length,
        records: current.map((entry) => entry.record),
      });
    }
    current = [];
  };
  lines.forEach((line, index) => {
    const match = line.match(RECORD_PREFIX);
    if (!match) {
      flush();
      return;
    }
    const label = match[1];
    const anchor = match[2].trim().split(/\s+/u)[0];
    current.push({ line: index + 1, record: { label, anchor, tokens: [`[${label}]`, anchor] } });
  });
  flush();
  return runs;
}

function maskForRecordMatching(text) {
  return maskMarkdownNodes(text, ["code", "inlineCode", "definition", "html", "yaml"]);
}

// Each source record must survive on its own line, in order, with its label
// and value associated. Reuses the semantic-evaluation boundary matcher so
// "record boundaries" mean the same thing everywhere.
export function checkRecordPreservation(snapshotText, candidateText, options = {}) {
  const runs = options.runs ?? detectRecordRuns(snapshotText);
  if (runs.length === 0) {
    return { ok: true, issues: [], warnings: [], runsChecked: 0, recordsChecked: 0 };
  }
  const records = [];
  for (const run of runs) {
    for (const record of run.records) records.push(record.tokens);
  }
  const boundary = evaluateRecordBoundaries(maskForRecordMatching(candidateText), records, {
    requirePrefix: true,
  });
  const issues = [];
  for (const entry of boundary.results) {
    if (!entry.error) continue;
    issues.push(createIssue("records", entry.error, { line: entry.line ?? null }));
  }
  return {
    ok: issues.length === 0,
    issues,
    warnings: [],
    runsChecked: runs.length,
    recordsChecked: records.length,
  };
}
