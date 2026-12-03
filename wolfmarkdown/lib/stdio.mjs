import { MAX_INPUT_BYTES, inputTooLarge, readRegularFileText } from "./publish.mjs";

export function isStdinPath(path) {
  return path === "-";
}

export async function readTextSource(path, { stdin = process.stdin, maxBytes = MAX_INPUT_BYTES } = {}) {
  if (!isStdinPath(path)) return readRegularFileText(path, { maxBytes });
  if (stdin.isTTY) {
    throw new Error("Standard input has no piped data; pipe Markdown input or pass a file path.");
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += buffer.length;
    if (length > maxBytes) throw inputTooLarge("Standard input", maxBytes);
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, length).toString("utf8");
}
