import { describe, expect, it } from "vitest";
import { maskArgsWithSchema, schemaHasSensitive, sensitiveArgValues, stepArgsWithSchema } from "./sensitive";

// I7: `x-sensitive` dentro array, tuple e schemi composti

const S = { type: "string", "x-sensitive": true };

describe("maskArgsWithSchema", () => {
  it("proprietà sensibili, anche annidate; il resto resta", () => {
    const schema = { type: "object", properties: { a: { type: "string" }, b: S, c: { type: "object", properties: { d: S, e: { type: "number" } } } } };
    expect(maskArgsWithSchema(schema, { a: "x", b: "segreto", c: { d: "altro", e: 3 }, extra: 1 })).toEqual({ a: "x", b: "***", c: { d: "***", e: 3 }, extra: 1 });
  });

  it("array di oggetti: ogni elemento con lo schema di items", () => {
    const schema = {
      type: "object",
      properties: { destinatari: { type: "array", items: { type: "object", properties: { nome: { type: "string" }, token: S } } } },
    };
    expect(maskArgsWithSchema(schema, { destinatari: [{ nome: "Ada", token: "t1" }, { nome: "Bob", token: "t2" }] })).toEqual({
      destinatari: [
        { nome: "Ada", token: "***" },
        { nome: "Bob", token: "***" },
      ],
    });
  });

  it("array di valori sensibili e array annidati", () => {
    const schema = { type: "object", properties: { chiavi: { type: "array", items: S }, matrice: { type: "array", items: { type: "array", items: { type: "object", properties: { pin: S } } } } } };
    expect(maskArgsWithSchema(schema, { chiavi: ["a", "b"], matrice: [[{ pin: "1" }], [{ pin: "2" }, { pin: "3" }]] })).toEqual({
      chiavi: ["***", "***"],
      matrice: [[{ pin: "***" }], [{ pin: "***" }, { pin: "***" }]],
    });
  });

  it("tuple: items come lista (draft 7) e prefixItems (2020-12)", () => {
    const tuple7 = { type: "object", properties: { coppia: { type: "array", items: [{ type: "string" }, S] } } };
    expect(maskArgsWithSchema(tuple7, { coppia: ["utente", "password", "oltre"] })).toEqual({ coppia: ["utente", "***", "oltre"] });
    const tuple2020 = { type: "object", properties: { coppia: { type: "array", prefixItems: [S, { type: "string" }], items: S } } };
    expect(maskArgsWithSchema(tuple2020, { coppia: ["segreto", "chiaro", "oltre"] })).toEqual({ coppia: ["***", "chiaro", "***"] });
  });

  it("schemi composti con qualcosa di sensibile: tutto il valore oscurato", () => {
    for (const key of ["oneOf", "anyOf", "allOf"]) {
      const schema = { type: "object", properties: { cred: { [key]: [{ type: "object", properties: { token: S } }, { type: "string" }] }, ok: { type: "string" } } };
      expect(maskArgsWithSchema(schema, { cred: { token: "t", altro: "x" }, ok: "y" })).toEqual({ cred: "***", ok: "y" });
    }
    const additional = { type: "object", properties: { headers: { type: "object", additionalProperties: S } } };
    expect(maskArgsWithSchema(additional, { headers: { Authorization: "Bearer x" } })).toEqual({ headers: "***" });
    const pattern = { type: "object", properties: { mappa: { type: "object", patternProperties: { "^k": S } } } };
    expect(maskArgsWithSchema(pattern, { mappa: { k1: "x" } })).toEqual({ mappa: "***" });
    // Composto alla radice: tutti gli argomenti oscurati, la forma di oggetto resta (args_public, passi)
    const root = { type: "object", anyOf: [{ properties: { token: S } }] };
    expect(maskArgsWithSchema(root, { token: "t", a: 1 })).toEqual({ token: "***", a: "***" });
    expect(stepArgsWithSchema(root, { token: "t" })).toEqual({ token: "***" });
  });

  it("schemi composti senza nulla di sensibile: valore invariato", () => {
    const schema = { type: "object", properties: { v: { oneOf: [{ type: "string" }, { type: "number" }] }, h: { type: "object", additionalProperties: { type: "string" } } } };
    const args = { v: "x", h: { a: "b" } };
    expect(maskArgsWithSchema(schema, args)).toEqual(args);
  });

  it("valore di tipo diverso dallo schema con parti sensibili: oscurato per intero", () => {
    const schema = { type: "object", properties: { lista: { type: "array", items: { type: "object", properties: { token: S } } } } };
    expect(maskArgsWithSchema(schema, { lista: "token=abc" })).toEqual({ lista: "***" });
    expect(maskArgsWithSchema(schema, { lista: [{ token: "t" }, "token=abc", null] })).toEqual({ lista: [{ token: "***" }, "***", null] });
  });

  it("non modifica il valore ricevuto", () => {
    const args = { lista: [{ token: "t" }] };
    maskArgsWithSchema({ type: "object", properties: { lista: { type: "array", items: { type: "object", properties: { token: S } } } } }, args);
    expect(args).toEqual({ lista: [{ token: "t" }] });
  });
});

describe("schemaHasSensitive", () => {
  it("vede x-sensitive dentro items, tuple e composti", () => {
    expect(schemaHasSensitive({ type: "object", properties: { a: { type: "string" } } })).toBe(false);
    expect(schemaHasSensitive({ type: "object", properties: { a: { type: "array", items: { properties: { t: S } } } } })).toBe(true);
    expect(schemaHasSensitive({ type: "object", properties: { a: { type: "array", items: [{}, S] } } })).toBe(true);
    expect(schemaHasSensitive({ type: "object", properties: { a: { oneOf: [{}, S] } } })).toBe(true);
    expect(schemaHasSensitive({ type: "object", additionalProperties: S })).toBe(true);
  });
});

describe("stepArgsWithSchema", () => {
  it("argomenti non oggetto: _raw oscurato se lo schema ha parti sensibili, anche dentro un array", () => {
    expect(stepArgsWithSchema({ type: "object", properties: { l: { type: "array", items: S } } }, "testo")).toEqual({ _raw: "***" });
    expect(stepArgsWithSchema({ type: "object", properties: { l: { type: "array", items: { type: "string" } } } }, "testo")).toEqual({ _raw: "testo" });
  });
});

describe("sensitiveArgValues", () => {
  it("raccoglie i valori sensibili anche dentro array e composti", () => {
    const schema = {
      type: "object",
      properties: {
        a: { type: "string" },
        destinatari: { type: "array", items: { type: "object", properties: { nome: { type: "string" }, token: S } } },
        cred: { anyOf: [{ type: "object", properties: { pin: S } }] },
      },
    };
    expect(sensitiveArgValues(schema, { a: "x", destinatari: [{ nome: "Ada", token: "t1" }, { token: "t2" }], cred: { pin: 1234, note: "n" } }).sort()).toEqual(
      ["1234", "n", "t1", "t2"].sort(),
    );
  });
});
