const OPEN = /^(\s*)(`{3,}|~{3,})/;
const CLOSE = /^(\s*)(`{3,}|~{3,})[ \t]*$/;
const LIST_ITEM = /^(\s*)([-*+]|\d{1,9}[.)])([ \t]*)/;
// Characters `.` never matches. Rejecting them on the remainder keeps the
// semantics of a `(.*)$` tail without its quadratic backtracking.
const LINE_TERMINATOR = /[\r\u2028\u2029]/;

function leadingIndent(line) {
  let indent = 0;
  for (const char of line) {
    if (char === " ") indent += 1;
    else if (char === "\t") indent += 4 - (indent % 4);
    else break;
  }
  return indent;
}

function openingFence(line) {
  const match = line.match(OPEN);
  if (!match) return null;
  const marker = match[2];
  const info = line.slice(match[0].length);
  if (LINE_TERMINATOR.test(info)) return null;
  if (marker.startsWith("`") && info.includes("`")) return null;
  return { char: marker[0], length: marker.length, indent: leadingIndent(line) };
}

function columnWidth(text, start = 0) {
  let width = start;
  for (const char of text) {
    if (char === "\t") width += 4 - (width % 4);
    else width += 1;
  }
  return width;
}

function listContentIndent(line) {
  const match = line.match(LIST_ITEM);
  if (!match) return null;
  const rest = line.slice(match[0].length);
  if (LINE_TERMINATOR.test(rest)) return null;
  if (match[3].length === 0 && rest.length > 0) return null;
  const markerStart = columnWidth(match[1]);
  const afterMarker = markerStart + match[2].length;
  const padding = match[3].length === 0 ? 1 : columnWidth(match[3], afterMarker) - afterMarker;
  return afterMarker + padding;
}

function fitsUnder(parent, indent) {
  if (parent.contentIndent === undefined) parent.contentIndent = listContentIndent(parent.line);
  return parent.contentIndent != null && indent <= parent.contentIndent + 3;
}

function nearestShallower(parents, indent) {
  let low = 0;
  let high = parents.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (parents[middle].indent < indent) low = middle + 1;
    else high = middle;
  }
  return low > 0 ? parents[low - 1] : null;
}

// An indented line may hold a fence only when the nearest earlier non-blank
// line with a smaller indent is a list item whose content it sits inside.
// `parents` keeps candidate lines with strictly increasing indents, so each
// line is pushed and popped once instead of rescanning the whole prefix.
function fenceAllowance(lines) {
  const allowed = Array.from({ length: lines.length }, () => false);
  const parents = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const indent = leadingIndent(line);
    const blank = line.trim() === "";
    if (!blank) {
      while (parents.length > 0 && parents[parents.length - 1].indent >= indent) parents.pop();
    }
    if (indent <= 3) {
      allowed[index] = true;
    } else {
      const parent = blank ? nearestShallower(parents, indent) : parents[parents.length - 1];
      allowed[index] = parent != null && fitsUnder(parent, indent);
    }
    if (!blank) parents.push({ line, indent, contentIndent: undefined });
  }
  return allowed;
}

function closingFence(line, open) {
  const match = line.match(CLOSE);
  if (!match) return false;
  if (leadingIndent(line) > open.indent + 3) return false;
  const marker = match[2];
  return marker[0] === open.char && marker.length >= open.length;
}

export function lineFenceStates(text) {
  const lines = text.split("\n");
  const allowed = fenceAllowance(lines);
  const inside = Array.from({ length: lines.length }, () => false);
  let open = null;
  let openLine = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (open) {
      inside[index] = true;
      if (allowed[index] && closingFence(line, open)) {
        open = null;
      }
      continue;
    }
    if (!allowed[index]) continue;
    const next = openingFence(line);
    if (next) {
      open = next;
      openLine = index + 1;
      inside[index] = true;
    }
  }
  return { lines, inside, open, openLine };
}

export function assertFencesBalanced(text) {
  const { open, openLine } = lineFenceStates(text);
  if (!open) return { ok: true, errors: [], openLine: 0 };
  const kind = open.char === "`" ? "backtick" : "tilde";
  const message = `Unclosed ${kind} fence starting on line ${openLine}.`;
  return { ok: false, errors: [message], openLine, message };
}
