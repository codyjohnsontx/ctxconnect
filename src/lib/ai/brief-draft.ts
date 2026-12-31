/**
 * What can be shown of a brief while the model is still writing it.
 *
 * The provider streams the brief as JSON text that is valid only once it is
 * whole, so the panel cannot JSON.parse it along the way. This reads the
 * top-level fields of the unfinished text instead: every finished value, and
 * the string being written, cut at the last whole character. It never guesses
 * past the text - an unfinished number, object or array is left out until it
 * closes.
 *
 * Pure and free of Prisma so the server that reads the stream and the panel
 * that shows it share one shape.
 */

/** The fields the panel shows up front, as far as the model has written them. */
export type BriefDraft = {
  summary: string;
  /** Absent until the model reaches the field. */
  suggestedDepartment?: string | null;
  suggestedNextAction?: string;
  suggestedReply?: string | null;
};

/** One line of the streamed answer from POST /api/ai/ops-brief. */
export type BriefStreamEvent<Insight> =
  | { draft: BriefDraft }
  /** `notice` says why this is not a brief just written, when it is not. */
  | { insight: Insight; notice?: string }
  | { error: string; status: number; reason?: string };

export const BRIEF_STREAM_CONTENT_TYPE = "application/x-ndjson";

/** The draft in `text`, or null until the summary has its first words. */
export function briefDraftFrom(text: string): BriefDraft | null {
  const fields = readPartialJsonObject(text);
  const summary = typeof fields.summary === "string" ? fields.summary.trimStart() : "";

  if (!summary) {
    return null;
  }

  const draft: BriefDraft = { summary };

  if ("suggestedDepartment" in fields) {
    draft.suggestedDepartment = stringOrNull(fields.suggestedDepartment);
  }

  if (typeof fields.suggestedNextAction === "string") {
    draft.suggestedNextAction = fields.suggestedNextAction;
  }

  // An empty string is a reply not yet begun, not the absence of one: the
  // finished brief is what reads a written "" as null.
  if (fields.suggestedReply === null) {
    draft.suggestedReply = null;
  } else if (typeof fields.suggestedReply === "string" && fields.suggestedReply.trim()) {
    draft.suggestedReply = fields.suggestedReply;
  }

  return draft;
}

function stringOrNull(value: unknown) {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

/**
 * The top-level fields of a JSON object that may stop anywhere. A string that
 * is still being written is returned as far as it goes; any other unfinished
 * value is left out, and so is everything after it.
 */
export function readPartialJsonObject(text: string): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  let at = skipSpace(text, 0);

  if (text[at] !== "{") {
    return fields;
  }

  at += 1;

  for (;;) {
    at = skipSpace(text, at);

    if (text[at] === ",") {
      at = skipSpace(text, at + 1);
    }

    if (at >= text.length || text[at] === "}" || text[at] !== '"') {
      return fields;
    }

    const key = readString(text, at);

    if (!key.closed) {
      return fields;
    }

    at = skipSpace(text, key.end);

    if (text[at] !== ":") {
      return fields;
    }

    at = skipSpace(text, at + 1);

    if (at >= text.length) {
      return fields;
    }

    const opener = text[at];

    if (opener === '"') {
      const value = readString(text, at);
      fields[key.value] = value.value;

      if (!value.closed) {
        return fields;
      }

      at = value.end;
    } else if (opener === "{" || opener === "[") {
      const end = skipComposite(text, at);

      if (end === null) {
        return fields;
      }

      try {
        fields[key.value] = JSON.parse(text.slice(at, end));
      } catch {
        return fields;
      }

      at = end;
    } else {
      const match = /^[^,}\]\s]+/.exec(text.slice(at));
      const end = at + (match?.[0].length ?? 0);

      // A literal that runs to the end of the text may still be growing.
      if (!match || end >= text.length) {
        return fields;
      }

      try {
        fields[key.value] = JSON.parse(match[0]);
      } catch {
        return fields;
      }

      at = end;
    }
  }
}

function skipSpace(text: string, at: number) {
  while (at < text.length && /\s/.test(text[at])) {
    at += 1;
  }

  return at;
}

const SIMPLE_ESCAPES: Record<string, string> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

/** Reads the string starting at the quote at `start`, as far as it is written. */
function readString(text: string, start: number) {
  let value = "";
  let at = start + 1;

  while (at < text.length) {
    const char = text[at];

    if (char === '"') {
      return { value, closed: true, end: at + 1 };
    }

    if (char !== "\\") {
      value += char;
      at += 1;
      continue;
    }

    const escape = text[at + 1];

    if (escape === undefined) {
      break;
    }

    if (escape === "u") {
      const hex = text.slice(at + 2, at + 6);

      if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
        break;
      }

      value += String.fromCharCode(Number.parseInt(hex, 16));
      at += 6;
      continue;
    }

    value += SIMPLE_ESCAPES[escape] ?? escape;
    at += 2;
  }

  // Half of a surrogate pair is not a character yet.
  if (/[\uD800-\uDBFF]$/.test(value)) {
    value = value.slice(0, -1);
  }

  return { value, closed: false, end: text.length };
}

/** The index just past the object or array opening at `start`, or null if it is unfinished. */
function skipComposite(text: string, start: number) {
  let depth = 0;
  let at = start;

  while (at < text.length) {
    const char = text[at];

    if (char === '"') {
      const string = readString(text, at);

      if (!string.closed) {
        return null;
      }

      at = string.end;
      continue;
    }

    if (char === "{" || char === "[") {
      depth += 1;
    } else if (char === "}" || char === "]") {
      depth -= 1;

      if (depth === 0) {
        return at + 1;
      }
    }

    at += 1;
  }

  return null;
}

/**
 * Reads the streamed answer one event at a time. An event is a line, and the
 * route ends every one with a newline, so text after the last newline is a
 * line the connection cut off rather than an event. Reading stops at the
 * finished brief or the failure, and a stream that ends before either is
 * reported as having ended early.
 */
export async function readBriefStream<Insight>(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: BriefStreamEvent<Insight>) => void,
) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffered = "";

  try {
    for (;;) {
      const { done, value } = await reader.read();

      if (done) {
        throw new Error("The brief stream ended before the brief did.");
      }

      buffered += decoder.decode(value, { stream: true });
      const lines = buffered.split("\n");
      buffered = lines.pop() ?? "";

      for (const line of lines) {
        if (!line.trim()) {
          continue;
        }

        const event = JSON.parse(line) as BriefStreamEvent<Insight>;
        onEvent(event);

        // Nothing after the brief or its failure can change what she sees, so
        // a connection that drops after it is not an error.
        if ("insight" in event || "error" in event) {
          return;
        }
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}
