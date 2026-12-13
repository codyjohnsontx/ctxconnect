/**
 * A small TOON (Token-Oriented Object Notation) encoder, written for the brief
 * latency benchmark rather than taken as a dependency.
 *
 * TOON keeps JSON's data model and drops most of its punctuation: an object is
 * `key: value` lines indented two spaces a level, and an array of objects that
 * all have the same primitive fields becomes a table - the field names once in
 * a header, `messages[3]{at,direction,body}:`, then one comma-separated row per
 * item. That table is where it is meant to save tokens, and a conversation's
 * messages are exactly that shape.
 *
 * This covers what the brief's context contains: objects, primitives, arrays
 * of primitives, tables, and a `- ` list for any other array. Strings are
 * quoted only where a bare one would read as something else, following the
 * spec's rules (https://github.com/toon-format/spec): empty, padded, a
 * keyword or number lookalike, a leading hyphen or #, or a character that is
 * structure here - the comma delimiter, a colon, a quote, a backslash,
 * brackets, braces or a control character.
 */

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

const INDENT = "  ";

export function encodeToon(value: Json): string {
  if (isObject(value)) {
    return objectLines(value, 0).join("\n");
  }

  if (Array.isArray(value)) {
    return arrayLines(null, value, 0).join("\n");
  }

  return primitive(value);
}

function isObject(value: Json): value is { [key: string]: Json } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPrimitive(value: Json): value is string | number | boolean | null {
  return value === null || typeof value !== "object";
}

function objectLines(object: { [key: string]: Json }, depth: number): string[] {
  const pad = INDENT.repeat(depth);
  const lines: string[] = [];

  for (const [key, value] of Object.entries(object)) {
    if (isObject(value)) {
      lines.push(`${pad}${encodeKey(key)}:`, ...objectLines(value, depth + 1));
    } else if (Array.isArray(value)) {
      lines.push(...arrayLines(key, value, depth));
    } else {
      lines.push(`${pad}${encodeKey(key)}: ${primitive(value)}`);
    }
  }

  return lines;
}

/** The shared field list when every item is an object of the same primitive fields. */
function tableFields(items: Json[]): string[] | null {
  if (items.length === 0 || !items.every(isObject)) {
    return null;
  }

  const fields = Object.keys(items[0] as { [key: string]: Json });

  const uniform = items.every((item) => {
    const keys = Object.keys(item as { [key: string]: Json });
    return (
      keys.length === fields.length &&
      fields.every((field) => field in (item as object) && isPrimitive((item as { [key: string]: Json })[field]))
    );
  });

  return uniform && fields.length > 0 ? fields : null;
}

function arrayLines(key: string | null, items: Json[], depth: number): string[] {
  const pad = INDENT.repeat(depth);
  const name = key === null ? "" : encodeKey(key);
  const header = `${pad}${name}[${items.length}]`;

  if (items.length === 0) {
    return [`${header}:`];
  }

  if (items.every(isPrimitive)) {
    return [`${header}: ${(items as Array<string | number | boolean | null>).map(primitive).join(",")}`];
  }

  const fields = tableFields(items);

  if (fields) {
    const rowPad = INDENT.repeat(depth + 1);
    return [
      `${header}{${fields.map(encodeKey).join(",")}}:`,
      ...items.map(
        // tableFields admitted only objects whose fields are all primitive.
        (item) =>
          `${rowPad}${fields
            .map((field) => primitive((item as { [key: string]: string | number | boolean | null })[field]))
            .join(",")}`,
      ),
    ];
  }

  const lines = [`${header}:`];
  const itemPad = INDENT.repeat(depth + 1);

  for (const item of items) {
    if (isObject(item)) {
      // The first field rides on the hyphen's line; the rest line up under it.
      const [first, ...rest] = objectLines(item, depth + 2);
      lines.push(`${itemPad}- ${(first ?? "").trimStart()}`, ...rest);
    } else if (Array.isArray(item)) {
      const [first, ...rest] = arrayLines(null, item, depth + 2);
      lines.push(`${itemPad}- ${(first ?? "").trimStart()}`, ...rest);
    } else {
      lines.push(`${itemPad}- ${primitive(item)}`);
    }
  }

  return lines;
}

function primitive(value: string | number | boolean | null): string {
  if (value === null) {
    return "null";
  }

  if (typeof value === "number") {
    return Number.isFinite(value) ? String(Object.is(value, -0) ? 0 : value) : "null";
  }

  if (typeof value === "boolean") {
    return String(value);
  }

  return needsQuotes(value) ? quote(value) : value;
}

function needsQuotes(value: string) {
  return (
    value === "" ||
    value !== value.trim() ||
    value === "true" ||
    value === "false" ||
    value === "null" ||
    // The spec's numeric-like pattern (section 7.2), which also covers "+1" and "05".
    /^[+-]?[0-9]+(?:\.[0-9]+)?(?:e[+-]?[0-9]+)?$/i.test(value) ||
    // A leading "-" reads as a list item, and a line that starts with "#" is a
    // comment a decoder drops - a table row whose first cell is "#48219 ..." would vanish.
    value.startsWith("-") ||
    value.startsWith("#") ||
    /[,:"\\[\]{}\u0000-\u001f]/.test(value)
  );
}

function quote(value: string) {
  return `"${value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t")
    // Any other control character has no short escape in TOON; JSON's form
    // keeps it readable rather than leaving a raw control byte in the prompt.
    .replace(/[\u0000-\u001f]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)}"`;
}

function encodeKey(key: string) {
  return /^[A-Za-z_][A-Za-z0-9_.]*$/.test(key) ? key : quote(key);
}
