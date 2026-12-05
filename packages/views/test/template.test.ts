// D158: the Mustache renderer. Every case of the six vendored Mustache spec files (v1.4.2) passes through `renderText`
// with the spec's own encoding (HTML escape for `{{x}}`, identity for `{{{x}}}` and `{{&x}}`), then the rules of the
// renderer that the spec does not cover: bound values (`renderSegments`), S73, S78, partials limits, parse errors.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { assert, harness } from "../../../test-support/harness.ts";
import { parseTemplate, renderSegments, renderText, TemplateError } from "../src/index.ts";
import { MAX_DEPTH, MAX_RENDER_NODES, MAX_RENDER_TEXT, RenderLimitError, valueSize } from "../src/template.ts";

const { describe, test } = harness(import.meta.url);

const suiteDir = fileURLToPath(new URL("../../../conformance/third-party/mustache-spec/", import.meta.url));
const FILES = ["comments", "delimiters", "interpolation", "inverted", "partials", "sections"] as const;

interface SpecCase {
  name: string;
  desc: string;
  data: unknown;
  template: string;
  partials?: Record<string, string>;
  expected: string;
}

const escapeHtml = (text: string): string => text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const specEncode = (value: unknown, tag: "escaped" | "raw"): string => (tag === "escaped" ? escapeHtml(String(value)) : String(value));

for (const file of FILES) {
  const suite = JSON.parse(readFileSync(`${suiteDir}${file}.json`, "utf8")) as { tests: SpecCase[] };
  describe(`Mustache spec v1.4.2: ${file}.json (${suite.tests.length} cases)`, () => {
    for (const entry of suite.tests) {
      test(entry.name, () => {
        const output = renderText(parseTemplate(entry.template), entry.data, specEncode, entry.partials);
        assert.equal(output, entry.expected);
      });
    }
  });
}

function failure(run: () => unknown): TemplateError {
  try {
    run();
  } catch (error) {
    if (error instanceof TemplateError) return error;
    throw error;
  }
  throw new assert.AssertionError({ message: "expected a TemplateError, nothing was thrown" });
}

const identity = (value: unknown): string => String(value);

describe("renderSegments (D158)", () => {
  test("text and bound values, adjacent text merged", () => {
    const template = parseTemplate("year = {{year}}{{#m}} AND m = {{m}}{{/m}}");
    assert.deepEqual(renderSegments(template, { year: 2026 }), ["year = ", { value: 2026 }]);
    assert.deepEqual(renderSegments(template, { year: 2026, m: 3 }), ["year = ", { value: 2026 }, " AND m = ", { value: 3 }]);
  });

  test("{{{x}}} and {{&x}} bind the value too, and a value is never turned into text", () => {
    const date = new Date(0);
    const when = parseTemplate("a {{{d}}} b {{&d}} c {{d}}");
    assert.deepEqual(renderSegments(when, { d: date }), ["a ", { value: date }, " b ", { value: date }, " c ", { value: date }]);
    const bound = renderSegments(parseTemplate("{{x}}"), { x: { $gt: 1 } });
    assert.deepEqual(bound, [{ value: { $gt: 1 } }]);
  });

  test("an empty template and a template without interpolation", () => {
    assert.deepEqual(renderSegments(parseTemplate(""), {}), []);
    assert.deepEqual(renderSegments(parseTemplate("{{! nothing }}a{{^x}}b{{/x}}"), {}), ["ab"]);
  });

  test("partials contribute segments", () => {
    assert.deepEqual(renderSegments(parseTemplate("a {{>p}}"), { v: 1 }, { p: "b {{v}}" }), ["a b ", { value: 1 }]);
  });
});

describe("values (D158, S73, S78)", () => {
  test("S73: a missing or null value interpolates nothing and the encoder is not called", () => {
    const calls: unknown[] = [];
    const encode = (value: unknown): string => {
      calls.push(value);
      return String(value);
    };
    assert.equal(renderText(parseTemplate("[{{x}}][{{{x}}}][{{&x}}]"), { x: null }, encode), "[][][]");
    assert.equal(renderText(parseTemplate("[{{x}}][{{a.b}}]"), {}, encode), "[][]");
    assert.deepEqual(calls, []);
    assert.deepEqual(renderSegments(parseTemplate("{{x}}"), { x: null }), []);
  });

  test("an empty string, 0 and false are values: the encoder receives them", () => {
    assert.equal(renderText(parseTemplate("[{{a}}][{{b}}][{{c}}]"), { a: "", b: 0, c: false }, (value) => JSON.stringify(value)), '[""][0][false]');
  });

  test("S78: a section renders for 0 and the empty string, not for missing, null, false or an empty list", () => {
    const template = parseTemplate("{{#x}}set{{/x}}{{^x}}unset{{/x}}");
    const render = (data: unknown): string => renderText(template, data, identity);
    assert.equal(render({ x: 0 }), "set");
    assert.equal(render({ x: "" }), "set");
    assert.equal(render({ x: true }), "set");
    assert.equal(render({ x: {} }), "set");
    assert.equal(render({ x: [0] }), "set");
    assert.equal(render({}), "unset");
    assert.equal(render({ x: null }), "unset");
    assert.equal(render({ x: false }), "unset");
    assert.equal(render({ x: [] }), "unset");
  });

  test("a list repeats and an object pushes a context", () => {
    assert.equal(renderText(parseTemplate("{{#l}}<{{.}}>{{/l}}"), { l: [1, 2, 3] }, identity), "<1><2><3>");
    assert.equal(renderText(parseTemplate("{{#o}}{{a}}{{b}}{{/o}}"), { o: { a: 1 }, b: 2 }, identity), "12");
  });

  test("functions never reach a template: they are missing", () => {
    const data = { f: () => "x", o: { g: () => "y" } };
    assert.equal(renderText(parseTemplate("[{{f}}][{{o.g}}]{{#f}}s{{/f}}{{^f}}i{{/f}}"), data, identity), "[][]i");
  });

  test("only own properties are read: nothing comes from the prototype", () => {
    assert.equal(renderText(parseTemplate("[{{constructor}}][{{toString}}][{{__proto__}}][{{a.constructor}}]"), { a: {} }, identity), "[][][][]");
    assert.equal(renderText(parseTemplate("{{#list}}{{length}}{{/list}}"), { list: [1] }, identity), "");
  });
});

describe("partials (D158)", () => {
  test("a missing partial renders empty", () => {
    assert.equal(renderText(parseTemplate("a{{>nope}}b"), {}, identity), "ab");
    assert.equal(renderText(parseTemplate("a{{>toString}}b"), {}, identity, {}), "ab");
  });

  test("a partial name is looked up as an own member of the partials", () => {
    assert.equal(renderText(parseTemplate("{{>p}}"), { v: 1 }, identity, { p: "<{{v}}>" }), "<1>");
  });

  test("the nesting of partials is bounded: a partial that includes itself is a TemplateError", () => {
    const error = failure(() => renderText(parseTemplate("{{>p}}"), {}, identity, { p: "x{{>p}}" }));
    assert.match(error.message, /nested/);
    assert.equal(typeof error.offset, "number");
  });

  test("a parse error inside a partial is a TemplateError", () => {
    failure(() => renderText(parseTemplate("{{>p}}"), {}, identity, { p: "{{#a}}" }));
  });
});

describe("parse errors (D158)", () => {
  test("an unclosed or mismatched section, a stray closing tag", () => {
    const open = failure(() => parseTemplate("x {{#a}}"));
    assert.equal(open.offset, 2);
    assert.match(open.message, /unclosed/);
    const mismatch = failure(() => parseTemplate("{{#a}}{{/b}}"));
    assert.equal(mismatch.offset, 6);
    failure(() => parseTemplate("{{^a}}{{/b}}"));
    const stray = failure(() => parseTemplate("ab{{/a}}"));
    assert.equal(stray.offset, 2);
  });

  test("a bad delimiter change", () => {
    const error = failure(() => parseTemplate("{{=x=}}"));
    assert.equal(error.offset, 0);
    failure(() => parseTemplate("{{=<% %>}}"));
    failure(() => parseTemplate("{{=a b c=}}"));
    failure(() => parseTemplate("{{= =}}"));
  });

  test("an unclosed tag, an empty tag name", () => {
    const unclosed = failure(() => parseTemplate("ab {{a"));
    assert.equal(unclosed.offset, 3);
    failure(() => parseTemplate("{{{a}}"));
    failure(() => parseTemplate("{{}}"));
    failure(() => parseTemplate("{{# }}x{{/ }}"));
  });

  test("a TemplateError has a message and an offset and is an Error", () => {
    const error = failure(() => parseTemplate("{{a"));
    assert.ok(error instanceof Error);
    assert.equal(error.name, "TemplateError");
    assert.equal(typeof error.message, "string");
    assert.equal(error.offset, 0);
  });
});

describe("limits (S86, D158)", () => {
  const nested = (n: number) => "{{#a}}".repeat(n) + "x" + "{{/a}}".repeat(n);

  test("sections nest at most 64 deep: one more is a TemplateError at parse, also a hostile 20,000", () => {
    assert.equal(MAX_DEPTH, 64);
    assert.equal(renderText(parseTemplate(nested(64)), { a: true }, String), "x");
    for (const n of [65, 20_000]) assert.throws(() => parseTemplate(nested(n)), (error: unknown) => error instanceof TemplateError && /nested deeper than 64/.test(error.message));
  });

  test("partials nest at most 64 deep at render", () => {
    assert.throws(() => renderText(parseTemplate("{{>p}}"), {}, String, { p: "{{>p}}" }), TemplateError);
  });

  test("rendered text past 1 MiB is a RenderLimitError, before the output grows further", () => {
    assert.equal(MAX_RENDER_TEXT, 1024 * 1024);
    const big = "y".repeat(1024);
    assert.equal(renderText(parseTemplate("{{#l}}{{.}}{{/l}}"), { l: Array(1024).fill(big) }, String).length, MAX_RENDER_TEXT);
    assert.throws(() => renderText(parseTemplate("{{#l}}{{.}}{{/l}}"), { l: Array(1025).fill(big) }, String), RenderLimitError);
    assert.throws(() => renderSegments(parseTemplate(`${big}{{#l}}${big}{{/l}}`), { l: Array(1024).fill(1) }), RenderLimitError);
  });

  test("bound values count by size against the text budget: a large value repeated by many tags stops early", () => {
    const list = Array.from({ length: 50_000 }, (_, i) => `value-${i}`);
    assert.ok(valueSize(list, Infinity) > 400_000);
    assert.equal(valueSize({ ab: "cd", n: [1, true, null] }, Infinity), 1 + 2 + 2 + 1 + 1 + 3);
    const cut = valueSize(list, 10);
    assert.ok(cut > 10 && cut < 30, `stops just past the limit (${cut})`);
    const started = performance.now();
    assert.throws(() => renderSegments(parseTemplate("{{l}}".repeat(4000)), { l: list }), RenderLimitError);
    assert.ok(performance.now() - started < 2000);
    assert.equal(renderSegments(parseTemplate("{{l}}{{l}}"), { l: list.slice(0, 20_000) }).length, 2);
  });

  test("nested sections over one list stop at the node budget, also when they emit nothing", () => {
    const list = Array.from({ length: 60 }, (_, i) => `v${i}`);
    const started = performance.now();
    assert.throws(() => renderText(parseTemplate("{{#l}}{{#l}}{{#l}}{{#l}}, {{.}}{{/l}}{{/l}}{{/l}}{{/l}}"), { l: list }, String), RenderLimitError);
    assert.throws(() => renderSegments(parseTemplate("{{#l}}{{#l}}{{#l}}{{#l}}{{.}}{{/l}}{{/l}}{{/l}}{{/l}}"), { l: list }), RenderLimitError);
    assert.throws(() => renderText(parseTemplate("{{#l}}{{#l}}{{#l}}{{#l}}{{#l}}{{/l}}{{/l}}{{/l}}{{/l}}{{/l}}"), { l: list }, String), RenderLimitError);
    assert.throws(() => renderText(parseTemplate("{{>p}}{{>p}}"), {}, String, { p: "{{>p}}{{>p}}" }), (error: unknown) => error instanceof RenderLimitError || error instanceof TemplateError);
    assert.ok(performance.now() - started < 5000);
    assert.ok(MAX_RENDER_NODES >= 100_000);
    assert.equal(renderSegments(parseTemplate("{{#l}}{{.}}{{/l}}"), { l: Array(10_000).fill(1) }).length, 10_000);
  });
});
