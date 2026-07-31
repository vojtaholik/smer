export const MAX_EVENT_TITLE_BYTES = 4 * 1024;
export const MAX_EVENT_TEXT_BYTES = 64 * 1024;
export const MAX_EVENT_META_BYTES = 64 * 1024;

export function truncateUtf8(value: string, maxBytes: number, suffix = "\n<truncated>"): string {
  const encoded = Buffer.from(value);
  if (encoded.byteLength <= maxBytes) return value;

  const suffixBytes = Buffer.byteLength(suffix);
  const safeSuffix = suffixBytes <= maxBytes ? suffix : "";
  let end = Math.max(0, maxBytes - Buffer.byteLength(safeSuffix));
  while (end > 0 && (encoded[end] & 0xc0) === 0x80) end -= 1;
  return `${encoded.subarray(0, end).toString("utf8")}${safeSuffix}`;
}

export function joinUtf8(
  parts: string[],
  options: { maxBytes: number; separator?: string; suffix?: string },
): { text: string; truncated: boolean } {
  const separator = options.separator ?? "\n\n";
  const suffix = options.suffix ?? "\n<truncated>";
  const values = parts.filter(Boolean);
  const totalBytes = values.reduce(
    (total, value, index) => total + Buffer.byteLength(value) + (index ? Buffer.byteLength(separator) : 0),
    0,
  );
  if (totalBytes <= options.maxBytes) return { text: values.join(separator), truncated: false };

  const suffixBytes = Buffer.byteLength(suffix);
  const contentLimit = Math.max(0, options.maxBytes - Math.min(options.maxBytes, suffixBytes));
  const output: string[] = [];
  let used = 0;
  for (const value of values) {
    const prefix = output.length ? separator : "";
    const prefixBytes = Buffer.byteLength(prefix);
    if (used + prefixBytes >= contentLimit) break;
    const remaining = contentLimit - used - prefixBytes;
    const valueBytes = Buffer.byteLength(value);
    output.push(prefix, valueBytes <= remaining ? value : truncateUtf8(value, remaining, ""));
    used += prefixBytes + Math.min(valueBytes, remaining);
    if (valueBytes > remaining) break;
  }
  return { text: `${output.join("")}${suffixBytes <= options.maxBytes ? suffix : ""}`, truncated: true };
}

export function boundedStrings(
  values: Iterable<string>,
  options: { maxItems: number; maxBytes: number; maxItemBytes?: number },
): { values: string[]; truncated: boolean } {
  const output: string[] = [];
  const maxItemBytes = options.maxItemBytes ?? options.maxBytes;
  let used = 2;
  let truncated = false;
  for (const raw of values) {
    if (output.length >= options.maxItems) {
      truncated = true;
      break;
    }
    const value = truncateUtf8(raw, maxItemBytes, "");
    const bytes = Buffer.byteLength(JSON.stringify(value)) + (output.length ? 1 : 0);
    if (used + bytes > options.maxBytes) {
      truncated = true;
      break;
    }
    if (value !== raw) truncated = true;
    output.push(value);
    used += bytes;
  }
  return { values: output, truncated };
}
