// What a site no longer has of what 鼠兜, the Android app, asks of it. Phones that don't update go
// on asking for the same, so a field an old version reads can't be taken away or changed.
//
// It lives in mousepocket's contract/, and check.ts there puts a copy in each site's tests: change
// it there, not in a site.

type Schema = {
  $ref?: string;
  type?: string | string[];
  properties?: Record<string, Schema | undefined>;
  required?: string[];
  items?: Schema;
  prefixItems?: Schema[];
  additionalProperties?: Schema | boolean;
  propertyNames?: Schema;
  anyOf?: Schema[];
  oneOf?: Schema[];
  allOf?: Schema[];
  enum?: unknown[];
  const?: unknown;
  minimum?: number;
  maximum?: number;
};
type Content = { $ref?: string; content?: Record<string, { schema?: Schema } | undefined> };
type Parameter = { $ref?: string; name?: string; in?: string; required?: boolean; schema?: Schema };
type Operation = {
  parameters?: Parameter[];
  requestBody?: Content;
  responses?: Record<string, Content>;
};
const METHODS = ["get", "post", "put", "patch", "delete"] as const;
export type Document = {
  paths?: Record<string, { [method in (typeof METHODS)[number]]?: Operation }>;
  components?: { schemas?: Record<string, Schema | undefined> };
};

// A type, a list of one, or fields, whose names end in ? where they may be missing. In an answer
// that also stands for null. What is sent says each kind of value it may be: "integer|null", or the
// very words and numbers, "want|applied", "500", "1..30|null".
type Shape = string | Shape[] | { [field: string]: Shape | undefined };
type Call = {
  call: string;
  query?: Shape;
  body?: Shape;
  answer?: Shape;
  "answer?"?: Shape;
};
export type Contract = {
  absent?: string[];
  calls: Call[];
  types: Record<string, Shape | undefined>;
};

// What the app can do without, which for a new contract only says that this call never had it.
export const ABSENT = "isn't there";

const TYPES = ["string", "integer", "number", "boolean", "null"];

// Whether a value sent, by its type or as it is, is one the schema takes.
function fits(value: string, schema: Schema) {
  const only = schema.const === undefined ? schema.enum : [schema.const];
  if (only) return only.map(String).includes(value);
  if (schema.type === undefined || schema.type === value) return true;
  if (TYPES.includes(value)) return value === "integer" && schema.type === "number";
  if (schema.type === "integer" || schema.type === "number") {
    const [least = Number.NaN, most = least] = value.split("..").map(Number);
    return least >= (schema.minimum ?? least) && most <= (schema.maximum ?? most);
  }
  if (schema.type === "boolean") return value === "true" || value === "false";
  return schema.type === "string";
}

// The fields of a shape, by their plain names, and whether each may be missing.
function fieldsOf(shape: { [field: string]: Shape | undefined }) {
  return Object.entries(shape).flatMap(([field, inner]) =>
    inner === undefined
      ? []
      : [{ name: field.replace("?", ""), loose: field.endsWith("?"), inner }],
  );
}

export function broken(contract: Contract, document: Document): string[] {
  const problems: string[] = [];

  // The plain schemas one may be, null among them.
  function kinds(schema: Schema): Schema[] {
    if (schema.$ref !== undefined) {
      const name = schema.$ref.replace("#/components/schemas/", "");
      return kinds(document.components?.schemas?.[name] ?? {});
    }
    const some = schema.anyOf ?? schema.oneOf;
    if (some) return some.flatMap(kinds);
    if (schema.allOf) {
      const parts = schema.allOf.flatMap(kinds);
      return [
        {
          type: "object",
          properties: Object.fromEntries(parts.flatMap((p) => Object.entries(p.properties ?? {}))),
          required: parts.flatMap((p) => p.required ?? []),
        },
      ];
    }
    if (Array.isArray(schema.type)) return schema.type.map((type) => ({ ...schema, type }));
    const value = schema.const ?? schema.enum?.[0];
    if (schema.type === undefined && value !== undefined)
      return [{ ...schema, type: typeof value }];
    return [schema];
  }

  // What of an answer the app would no longer find.
  function lost(shape: Shape, schema: Schema, at: string, free: boolean) {
    if (shape === "any") return;
    const all = kinds(schema);
    const some = all.filter((s) => s.type !== "null");
    if (typeof shape === "string") {
      const named = contract.types[shape];
      if (named !== undefined) {
        lost(named, schema, `${at} (${shape})`, free);
        return;
      }
    }
    if (some.length < all.length && !free) problems.push(`${at} may be null`);
    if (typeof shape === "string") {
      // Few whole numbers are written down as such.
      const right = shape === "number" || shape === "integer" ? ["number", "integer"] : [shape];
      for (const s of some) {
        if (!right.includes(String(s.type)))
          problems.push(`${at} is ${String(s.type)}, not ${shape}`);
      }
    } else if (Array.isArray(shape)) {
      for (const s of some) {
        if (s.type !== "array") problems.push(`${at} is ${String(s.type)}, not a list`);
        for (const item of s.prefixItems ?? [s.items ?? {}]) {
          if (s.type === "array") for (const inner of shape) lost(inner, item, `${at}[]`, false);
        }
      }
    } else {
      for (const { name, loose, inner } of fieldsOf(shape)) lostIn(name, loose, inner, some, at);
    }
  }

  function lostIn(name: string, loose: boolean, inner: Shape, some: Schema[], at: string) {
    if (name === "*") {
      for (const s of some) {
        const each =
          typeof s.additionalProperties === "object"
            ? { "*": s.additionalProperties }
            : (s.properties ?? {});
        for (const [key, its] of Object.entries(each))
          if (its) lost(inner, its, `${at}.${key}`, true);
      }
      return;
    }
    const having = some.flatMap((s) => {
      const its = s.properties?.[name];
      return its ? [{ its, sure: s.required?.includes(name) ?? false }] : [];
    });
    if (having.length === 0) problems.push(`${at}.${name} ${loose ? ABSENT : "is gone"}`);
    if (!loose && having.some(({ sure }) => !sure)) problems.push(`${at}.${name} may be missing`);
    if (!loose && having.length > 0 && having.length < some.length) {
      problems.push(`${at}.${name} is only there sometimes`);
    }
    for (const { its } of having) lost(inner, its, `${at}.${name}`, loose);
  }

  // Why the site would turn down what the app sends.
  function refused(shape: Shape, schema: Schema, at: string): string[] {
    const all = kinds(schema);
    if (typeof shape === "string") {
      return shape
        .split("|")
        .filter((value) => !all.some((s) => fits(value, s)))
        .map((value) => `${at} no longer takes ${value}`);
    }
    const list = Array.isArray(shape);
    const ways = all
      .filter((s) => s.type === (list ? "array" : "object"))
      .map((s) => {
        if (!list) return refusedIn(shape, s, at);
        const items = s.prefixItems ?? [s.items ?? {}];
        return shape.flatMap((inner) => items.flatMap((item) => refused(inner, item, `${at}[]`)));
      });
    if (ways.length === 0) return [`${at} is no longer ${list ? "a list" : "an object"}`];
    // Of several ways to send it, the one it comes closest to is meant.
    return ways.reduce((best, way) => (way.length < best.length ? way : best));
  }

  function refusedIn(
    shape: Exclude<Shape, string | Shape[]>,
    schema: Schema,
    at: string,
  ): string[] {
    const fields = fieldsOf(shape);
    const other =
      typeof schema.additionalProperties === "object" ? schema.additionalProperties : undefined;
    const taken = fields.flatMap(({ name, inner }) => {
      const named = !schema.propertyNames || fits(name, schema.propertyNames);
      const its = schema.properties?.[name] ?? (named ? other : undefined);
      return its ? refused(inner, its, `${at} ${name}`) : [`${at} no longer takes ${name}`];
    });
    const always = fields.filter(({ loose }) => !loose).map(({ name }) => name);
    const lacking = (schema.required ?? []).filter((name) => !always.includes(name));
    return [...taken, ...lacking.map((name) => `${at} now has to be sent ${name}`)];
  }

  function check({ call, query = {}, body, answer, "answer?": perhaps }: Call) {
    const [method, path] = call.split(" ");
    const found = Object.entries(document.paths ?? {}).find(
      ([p]) => p.replaceAll(/\{[^}]+\}/g, "{}") === path,
    );
    const verb = METHODS.find((m) => m.toUpperCase() === method);
    const operation = verb && found?.[1][verb];
    if (!operation) {
      problems.push(`${call} is gone`);
      return;
    }
    const asked = (operation.parameters ?? []).flatMap((p) =>
      p.in === "query" && p.name !== undefined
        ? [{ name: p.name, needed: p.required, schema: p.schema ?? {} }]
        : [],
    );
    const parameters = {
      type: "object",
      properties: Object.fromEntries(asked.map((p) => [p.name, p.schema])),
      required: asked.filter((p) => p.needed).map((p) => p.name),
    };
    problems.push(...refused(query, parameters, `${call}?`));
    const sent = operation.requestBody?.content?.["application/json"]?.schema;
    if (sent) problems.push(...refused(body ?? {}, sent, call));
    else if (body !== undefined) problems.push(`${call} no longer takes JSON`);
    const read = answer ?? perhaps;
    if (read === undefined) return;
    const good = Object.entries(operation.responses ?? {}).find(([status]) =>
      status.startsWith("2"),
    );
    const schema = good?.[1].content?.["application/json"]?.schema;
    if (schema) lost(read, schema, call, perhaps !== undefined);
    else problems.push(`${call} no longer answers with JSON`);
  }

  for (const call of contract.calls) check(call);
  return [...new Set(problems)].filter((p) => !contract.absent?.includes(p));
}
