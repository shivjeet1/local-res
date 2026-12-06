import { test } from "node:test";
import assert from "node:assert/strict";
import { escapeCsv, toCsv } from "./csv.js";

test("quotes commas, quotes, and newlines", () => {
  assert.equal(escapeCsv("a,b"), '"a,b"');
  assert.equal(escapeCsv('say "hi"'), '"say ""hi"""');
  assert.equal(escapeCsv("a\nb"), '"a\nb"');
  assert.equal(escapeCsv("plain"), "plain");
});

test("prevents spreadsheet formula injection", () => {
  assert.equal(escapeCsv("=1+1"), "'=1+1");
  assert.equal(escapeCsv("+SUM(A1)"), "'+SUM(A1)");
  assert.equal(escapeCsv("@cmd"), "'@cmd");
});

test("builds CRLF rows", () => {
  assert.equal(toCsv(["a", "b"], [[1, "x,y"]]), 'a,b\r\n1,"x,y"');
});
