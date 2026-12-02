import { assert, harness } from "../../../test-support/harness.ts";

const { describe, test } = harness(import.meta.url);
import { CrudError } from "../src/errors.ts";
import { formatFieldList, formatFieldPath, parseFieldList, type FieldListItem } from "../src/field-list.ts";

const item = (path: string[], modifier = false): FieldListItem => ({ path, modifier });

function assertInvalid(fn: () => unknown, rule: string): CrudError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof CrudError, `expected a CrudError, got ${String(caught)}`);
  assert.equal(caught.code, "INVALID_INPUT");
  assert.equal(caught.rule, rule);
  return caught;
}

describe("parseFieldList text form (FIELD_LIST_TEXT, FIELD_LIST_PATHS)", () => {
  test("FIELD_LIST_TEXT: the example of section 3.3.1", () => {
    assert.deepEqual(parseFieldList('name,-"Total.value",address.city'), [
      item(["name"]),
      item(["Total.value"], true),
      item(["address", "city"]),
    ]);
  });

  test("FIELD_LIST_TEXT: an empty text is the empty list", () => {
    assert.deepEqual(parseFieldList(""), []);
  });

  test("FIELD_LIST_TEXT: commas inside quotes do not separate items", () => {
    assert.deepEqual(parseFieldList('"a,b",c'), [item(["a,b"]), item(["c"])]);
    assert.deepEqual(parseFieldList('x."a,b".y'), [item(["x", "a,b", "y"])]);
  });

  test("FIELD_LIST_TEXT: doubled quotes inside a quoted segment", () => {
    assert.deepEqual(parseFieldList('"say ""hi"", ok",b'), [item(['say "hi", ok']), item(["b"])]);
  });

  test("FIELD_LIST_TEXT: a segment that starts with - must be quoted", () => {
    assert.deepEqual(parseFieldList('-"-a"'), [item(["-a"], true)]);
    assert.deepEqual(parseFieldList('"-a"'), [item(["-a"])]);
    assert.deepEqual(parseFieldList('a."-b"'), [item(["a", "-b"])]);
    assertInvalid(() => parseFieldList("--a"), "FIELD_LIST_PATHS");
    assertInvalid(() => parseFieldList("a.-b"), "FIELD_LIST_PATHS");
  });

  test("FIELD_LIST_TEXT: a hyphen inside a plain segment needs no quotes", () => {
    assert.deepEqual(parseFieldList("first-name,-last-name"), [item(["first-name"]), item(["last-name"], true)]);
  });

  test("FIELDS_NAMES: names keep their spaces (no trimming)", () => {
    assert.deepEqual(parseFieldList("Customer name, total"), [item(["Customer name"]), item([" total"])]);
    assert.deepEqual(parseFieldList(" -a"), [item([" -a"])]);
    assert.deepEqual(parseFieldList("- a"), [item([" a"], true)]);
  });

  test("FIELD_LIST_PATHS: an empty item fails", () => {
    assertInvalid(() => parseFieldList("a,,b"), "FIELD_LIST_PATHS");
    assertInvalid(() => parseFieldList("a,"), "FIELD_LIST_PATHS");
    assertInvalid(() => parseFieldList(",a"), "FIELD_LIST_PATHS");
    assertInvalid(() => parseFieldList("-"), "FIELD_LIST_PATHS");
    assertInvalid(() => parseFieldList("a,-"), "FIELD_LIST_PATHS");
  });

  test("FIELD_LIST_PATHS: invalid paths fail with the UnQuery code", () => {
    const trailingDot = assertInvalid(() => parseFieldList("a."), "FIELD_LIST_PATHS");
    assert.equal(trailingDot.data.unqueryCode, "PATH_DOT_NOTATION");
    assertInvalid(() => parseFieldList('"a,b'), "FIELD_LIST_PATHS"); // unterminated quote
    assertInvalid(() => parseFieldList("a]"), "FIELD_LIST_PATHS");
    assertInvalid(() => parseFieldList("a\u0001"), "FIELD_LIST_PATHS");
  });

  test("FIELDS_NO_PREFIXES: names starting with $ or @ fail (UnQuery PATH_RESERVED_START)", () => {
    const error = assertInvalid(() => parseFieldList("$a"), "FIELD_LIST_PATHS");
    assert.equal(error.data.unqueryCode, "PATH_RESERVED_START");
    assertInvalid(() => parseFieldList("a.@b"), "FIELD_LIST_PATHS");
  });

  test("FIELD_LIST_NO_INDEX: an array index fails", () => {
    assertInvalid(() => parseFieldList("items[0]"), "FIELD_LIST_NO_INDEX");
    assertInvalid(() => parseFieldList("a,-items[1].price"), "FIELD_LIST_NO_INDEX");
    assertInvalid(() => parseFieldList(["items[0]"]), "FIELD_LIST_NO_INDEX");
    assertInvalid(() => parseFieldList("items[0]", { indexes: false }), "FIELD_LIST_NO_INDEX");
  });

  test("FIELD_LIST_NO_INDEX, SORTING_ARRAY_PATH: indexes as numbers with `indexes` (the Sorting Parameter)", () => {
    assert.deepEqual(parseFieldList("items[0].price,-m[1][2]", { indexes: true }), [
      { path: ["items", 0, "price"], modifier: false },
      { path: ["m", 1, 2], modifier: true },
    ]);
    assert.deepEqual(parseFieldList(['-"a,b"[3]'], { indexes: true }), [{ path: ["a,b", 3], modifier: true }]);
    assertInvalid(() => parseFieldList("items[-1]", { indexes: true }), "FIELD_LIST_PATHS");
    assertInvalid(() => parseFieldList("items[01]", { indexes: true }), "FIELD_LIST_PATHS");
    assertInvalid(() => parseFieldList("[0]", { indexes: true }), "FIELD_LIST_PATHS");
  });

  test("FIELD_LIST_NO_INDEX: a digit segment is a field name (UnQuery PATH_NUMERIC_SEGMENT)", () => {
    assert.deepEqual(parseFieldList("items.0.price"), [item(["items", "0", "price"])]);
  });

  test("FIELD_LIST_TEXT: brackets inside quotes are part of the name", () => {
    assert.deepEqual(parseFieldList('"items[0]"'), [item(["items[0]"])]);
  });

  test("duplicate paths are kept as given", () => {
    assert.deepEqual(parseFieldList("a,-a,a"), [item(["a"]), item(["a"], true), item(["a"])]);
  });

  test("errors carry the target when given", () => {
    const error = assertInvalid(() => parseFieldList("a,,b", { target: "sort" }), "FIELD_LIST_PATHS");
    assert.equal(error.target, "sort");
  });
});

describe("parseFieldList array form (FIELD_LIST_TEXT: other forms with the same meaning)", () => {
  test("one item per element, same - convention", () => {
    assert.deepEqual(parseFieldList(["name", "-age", 'a."b.c"']), [item(["name"]), item(["age"], true), item(["a", "b.c"])]);
  });

  test("an empty array is the empty list", () => {
    assert.deepEqual(parseFieldList([]), []);
  });

  test("a comma needs no quotes in an element", () => {
    assert.deepEqual(parseFieldList(["a,b"]), [item(["a,b"])]);
  });

  test("FIELD_LIST_PATHS: empty and non-string elements fail", () => {
    assertInvalid(() => parseFieldList([""]), "FIELD_LIST_PATHS");
    assertInvalid(() => parseFieldList(["-"]), "FIELD_LIST_PATHS");
    assertInvalid(() => parseFieldList([1 as unknown as string]), "FIELD_LIST_PATHS");
    assertInvalid(() => parseFieldList({} as unknown as string[]), "FIELD_LIST_PATHS");
  });
});

describe("formatFieldList (FIELD_LIST_TEXT)", () => {
  test("writes the example of section 3.3.1", () => {
    assert.equal(
      formatFieldList([item(["name"]), item(["Total.value"], true), item(["address", "city"])]),
      'name,-"Total.value",address.city',
    );
  });

  test("quotes segments with , or a leading -, and doubles quotes", () => {
    assert.equal(formatFieldList([item(["a,b"]), item(["-x"], true), item(['q"t']), item(["a[0]"])]), '"a,b",-"-x","q""t","a[0]"');
  });

  test("indexes as [n], read back with { indexes: true }", () => {
    const items = [{ path: ["items", 0, "price"], modifier: true }, { path: ["a,b", 1, 2], modifier: false }];
    const text = formatFieldList(items);
    assert.equal(text, '-items[0].price,"a,b"[1][2]');
    assert.deepEqual(parseFieldList(text, { indexes: true }), items);
    assert.equal(formatFieldPath(["-a", 0, "b.c"]), '"-a"[0]."b.c"');
    assert.throws(() => formatFieldPath([0, "a"]), /must start with a field name/);
  });

  test("round trip through parseFieldList", () => {
    const items = [
      item(["name"]),
      item(["Total.value"], true),
      item(["a,b", "-c", 'd"e', "f g"]),
      item([" lead"], true),
      item(["items", "0"]),
      item(["x-y"]),
    ];
    assert.deepEqual(parseFieldList(formatFieldList(items)), items);
  });

  test("an empty list is the empty text", () => assert.equal(formatFieldList([]), ""));

  test("rejects invalid paths", () => {
    assert.throws(() => formatFieldList([item([])]));
    assert.throws(() => formatFieldList([item(["$a"])]));
  });
});
