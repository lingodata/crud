// D141: the `schema` of a Schema Resource is stored as a JSON tree, not as an ECSON tree. In the core since D155, so
// that Views reads its `params` and `schema` the same way.
import { UnknownTag, type Codec } from "@ecson/core";
import { isPlainObject } from "./patch.ts";

/**
 * D141: normalizes a `schema` value to a JSON tree without escaping. A JSON Schema has keys that start with `$`
 * (`$ref`, `$defs`, `$schema`, `$id`) and ECSON encoding would escape them, so plain objects and arrays are walked and
 * keep their keys. A host value becomes its ECSON form with the Server's codec (`Date` becomes `{ "$date": ... }`), and
 * an `UnknownTag` its single member object: `{"$ref": "#/x"}` sent as ECSON decodes to one. Never mutates `value`.
 */
export function jsonTree(value: unknown, codec: Codec): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value) && !Object.is(value, -0)) return value;
  if (value instanceof UnknownTag) return Object.fromEntries([[value.tag, value.value]]);
  if (Array.isArray(value)) return value.map((element) => jsonTree(element, codec));
  if (isPlainObject(value)) {
    const tree: Record<string, unknown> = {};
    for (const name of Object.keys(value)) {
      const member = value[name];
      if (member === undefined) continue; // like JSON: an undefined member is absent
      // Own data property, so that a `__proto__` key never reaches the prototype setter.
      Object.defineProperty(tree, name, { value: jsonTree(member, codec), writable: true, enumerable: true, configurable: true });
    }
    return tree;
  }
  return codec.encode(value);
}
