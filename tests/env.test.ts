import { expect, test } from "bun:test";
import { parseEnvLine } from "@/config/env";

test.each([
  ["empty line", "", null],
  ["blank line", "   ", null],
  ["comment", "# a comment", null],
  ["indented comment", "   # indented comment", null],
  ["no '='", "just_a_key_no_equals", null],
  ["no key", "=value-without-key", null],
  ["basic pair", "FOO=bar", ["FOO", "bar"]],
  ["leading export", "export FOO=bar", ["FOO", "bar"]],
  ["double quotes", 'FOO="quoted value"', ["FOO", "quoted value"]],
  ["single quotes", "FOO='single quoted'", ["FOO", "single quoted"]],
  ["quotes inside a value", 'FOO=has"middle"quote', ["FOO", 'has"middle"quote']],
  ["inline comment", "FOO=bar  # inline comment", ["FOO", "bar"]],
  ["# inside quotes", 'FOO="value with # hash"', ["FOO", "value with # hash"]],
  ["\\n becomes a newline", "MULTI=line1\\nline2", ["MULTI", "line1\nline2"]],
  ["splits on the first '='", "URL=https://x.y/?k=v", ["URL", "https://x.y/?k=v"]],
  ["surrounding spaces", "  KEY  =  value  ", ["KEY", "value"]],
])("parseEnvLine: %s", (_name, line, pair) => {
  expect(parseEnvLine(line)).toEqual(pair && { key: pair[0]!, value: pair[1]! });
});
