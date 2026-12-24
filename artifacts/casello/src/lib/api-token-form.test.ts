import { describe, expect, it } from "vitest";
import { tokenCreateBody, tokenScopes } from "./api-token-form";

const none = { mcp: false, read: false, write: false, runs: false, agent: false };

describe("tokenScopes", () => {
  it("ambiti nell'ordine fisso; la scrittura comprende la lettura", () => {
    expect(tokenScopes({ ...none, mcp: true, write: true, runs: true })).toEqual(["mcp", "api:read", "api:write", "runs"]);
  });
  it("l'ambito agent è esclusivo", () => {
    expect(tokenScopes({ mcp: true, read: true, write: true, runs: true, agent: true })).toEqual(["agent"]);
  });
});

describe("tokenCreateBody", () => {
  const base = { name: "  Script  ", days: 30 };

  it("con l'ambito runs manda l'App scelta", () => {
    expect(tokenCreateBody({ ...base, scopes: ["runs"], appId: "7" })).toEqual({
      name: "Script",
      expiresInDays: 30,
      scopes: ["runs"],
      appId: 7,
    });
  });

  it("con l'ambito runs e senza App non si manda nulla", () => {
    expect(tokenCreateBody({ ...base, scopes: ["runs"], appId: "" })).toBeNull();
  });

  it("senza runs l'App non va nel corpo, anche se era stata scelta", () => {
    expect(tokenCreateBody({ ...base, scopes: ["mcp"], appId: "7" })).toEqual({ name: "Script", expiresInDays: 30, scopes: ["mcp"] });
  });

  it("nome, giorni o ambiti non validi: nessun corpo", () => {
    expect(tokenCreateBody({ ...base, name: "   ", scopes: ["mcp"], appId: "" })).toBeNull();
    expect(tokenCreateBody({ ...base, days: 91, scopes: ["mcp"], appId: "" })).toBeNull();
    expect(tokenCreateBody({ ...base, days: 1.5, scopes: ["mcp"], appId: "" })).toBeNull();
    expect(tokenCreateBody({ ...base, scopes: [], appId: "" })).toBeNull();
    expect(tokenCreateBody({ ...base, name: "x".repeat(101), scopes: ["mcp"], appId: "" })).toBeNull();
  });
});
