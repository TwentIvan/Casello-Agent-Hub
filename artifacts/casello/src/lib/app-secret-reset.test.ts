import { describe, expect, it } from "vitest";
import { sameOrigin, secretResetWarning, SECRET_RESET_MESSAGES } from "./app-secret-reset";

const app = {
  baseUrl: "https://hubup.example/api",
  internalBaseUrl: null,
  mcpUrl: "https://hubup.example/mcp",
  serviceAuth: { header: "Authorization", scheme: "Bearer" },
  serviceSecretSet: true,
  sourceRepo: "ivan/hub",
  sourceTokenSet: true,
};

describe("sameOrigin", () => {
  it("confronta schema, host minuscolo e porta effettiva", () => {
    expect(sameOrigin("https://hubup.example/api", "https://HUBUP.example:443/v2")).toBe(true);
    expect(sameOrigin("http://hubup.example", "https://hubup.example")).toBe(false);
    expect(sameOrigin("https://hubup.example", "https://hubup.example:8443")).toBe(false);
    expect(sameOrigin(null, "")).toBe(true);
    expect(sameOrigin(null, "https://hubup.example")).toBe(false);
  });
});

describe("secretResetWarning", () => {
  it("indirizzi: stessa origine nessun avviso, origine diversa avviso sul segreto", () => {
    expect(secretResetWarning({ baseUrl: "https://hubup.example/v2" }, app)).toBeNull();
    expect(secretResetWarning({ baseUrl: "http://hubup.example/api" }, app)).toBe("service");
    expect(secretResetWarning({ baseUrl: "https://hubup.example:8443/api" }, app)).toBe("service");
    expect(secretResetWarning({ mcpUrl: "https://altro.example/mcp" }, app)).toBe("service");
    expect(secretResetWarning({ mcpUrl: "" }, app)).toBe("service");
    expect(secretResetWarning({ internalBaseUrl: "http://localhost:3000" }, app)).toBe("service");
    expect(secretResetWarning({ internalBaseUrl: "" }, app)).toBeNull();
  });

  it("con un segreto nuovo digitato o senza segreto salvato: nessun avviso", () => {
    expect(secretResetWarning({ mcpUrl: "https://altro.example/mcp", serviceSecret: "nuovo" }, app)).toBeNull();
    expect(secretResetWarning({ mcpUrl: "https://altro.example/mcp" }, { ...app, serviceSecretSet: false })).toBeNull();
  });

  it("header di servizio: maiuscole e schema non contano, header diverso sì", () => {
    expect(secretResetWarning({ serviceAuth: { header: "authorization", scheme: null } }, app)).toBeNull();
    expect(secretResetWarning({ serviceAuth: { header: "X-Api-Key", scheme: "Bearer" } }, app)).toBe("service");
  });

  it("repository: cambiato senza token avviso sul token, con token nuovo nessuno; entrambi insieme", () => {
    expect(secretResetWarning({ sourceRepo: "ivan/altro" }, app)).toBe("source");
    expect(secretResetWarning({ sourceRepo: " ivan/hub " }, app)).toBeNull();
    expect(secretResetWarning({ sourceRepo: "ivan/altro", sourceToken: "ghp_x" }, app)).toBeNull();
    expect(secretResetWarning({ sourceRepo: "ivan/altro" }, { ...app, sourceTokenSet: false })).toBeNull();
    expect(secretResetWarning({ sourceRepo: "ivan/altro", mcpUrl: "https://altro.example/mcp" }, app)).toBe("both");
  });

  it("messaggi fissi senza punti esclamativi", () => {
    expect(SECRET_RESET_MESSAGES.service).toBe("Il segreto di servizio verrà cancellato: inseriscilo di nuovo nel campo qui sotto");
    for (const m of Object.values(SECRET_RESET_MESSAGES)) expect(m).not.toContain("!");
  });
});
