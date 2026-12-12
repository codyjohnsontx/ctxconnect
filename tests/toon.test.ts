import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { encodeToon } from "../scripts/brief-bench/toon";

// The benchmark's TOON encoder, held to the spec's own examples
// (https://github.com/toon-format/spec) and to the quoting cases a customer's
// text actually hits: commas, colons, quotes, newlines and leading hyphens.

describe("encodeToon", () => {
  it("writes a uniform array of objects as a table", () => {
    assert.equal(
      encodeToon({
        users: [
          { id: 1, name: "Alice", role: "admin" },
          { id: 2, name: "Bob", role: "user" },
        ],
      }),
      ["users[2]{id,name,role}:", "  1,Alice,admin", "  2,Bob,user"].join("\n"),
    );
  });

  it("nests objects by indentation and inlines primitive arrays", () => {
    assert.equal(
      encodeToon({ context: { task: "Our favorite hikes", tags: ["a", "b"], empty: [] } }),
      ["context:", "  task: Our favorite hikes", "  tags[2]: a,b", "  empty[0]:"].join("\n"),
    );
  });

  it("quotes only a string that would read as something else", () => {
    const encoded = encodeToon({
      plain: "Is my bike ready yet",
      comma: "Hi, it's Sam",
      colon: "Ready at 3:30",
      quote: 'She said "soon"',
      newline: "line one\nline two",
      hyphen: "- not a list item",
      number: "42",
      keyword: "null",
      empty: "",
      padded: " spaced ",
      unicode: "café 🏍️",
    });

    assert.equal(
      encoded,
      [
        "plain: Is my bike ready yet",
        'comma: "Hi, it\'s Sam"',
        'colon: "Ready at 3:30"',
        'quote: "She said \\"soon\\""',
        'newline: "line one\\nline two"',
        'hyphen: "- not a list item"',
        'number: "42"',
        'keyword: "null"',
        'empty: ""',
        'padded: " spaced "',
        "unicode: café 🏍️",
      ].join("\n"),
    );
  });

  it("writes a null cell bare and quotes a cell that holds the delimiter, inside a table row", () => {
    // The shape the brief's messages take: sender is null for the customer, and a
    // body often has a comma, which is the row delimiter and so must be quoted.
    assert.equal(
      encodeToon({
        messages: [
          { sender: null, body: "Hi, is it ready?" },
          { sender: "Alyssa Torres", body: "Yes" },
        ],
      }),
      ["messages[2]{sender,body}:", '  null,"Hi, is it ready?"', "  Alyssa Torres,Yes"].join("\n"),
    );
  });

  it("keeps null, booleans and numbers bare", () => {
    assert.equal(
      encodeToon({ sender: null, ok: true, confidence: 82, minus: -0 }),
      ["sender: null", "ok: true", "confidence: 82", "minus: 0"].join("\n"),
    );
  });

  it("falls back to a list when the items do not share their fields", () => {
    assert.equal(
      encodeToon({ items: [{ a: 1 }, { b: 2, c: 3 }, "x"] }),
      ["items[3]:", "  - a: 1", "  - b: 2", "    c: 3", "  - x"].join("\n"),
    );
  });
});
