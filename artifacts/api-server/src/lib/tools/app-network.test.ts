import http from "node:http";
import type { AddressInfo } from "node:net";
import type dns from "node:dns";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  APP_NETWORK_MESSAGES,
  AppNetworkError,
  appFetch,
  appInternalHosts,
  appLookup,
  checkAppAddress,
  discardedInternalHosts,
} from "./app-network";

const ENV_KEYS = ["APP_INTERNAL_HOSTS", "CASELLO_TEST_ALLOW_LOOPBACK", "NODE_ENV"] as const;
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  delete process.env["APP_INTERNAL_HOSTS"];
  delete process.env["CASELLO_TEST_ALLOW_LOOPBACK"];
  process.env["NODE_ENV"] = "test";
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const NOT_ALLOWED = APP_NETWORK_MESSAGES.notAllowed;

describe("appInternalHosts", () => {
  it("vale localhost:3000 se la variabile non è impostata, nessuno se è vuota", () => {
    expect([...appInternalHosts()]).toEqual(["localhost:3000"]);
    process.env["APP_INTERNAL_HOSTS"] = "";
    expect(appInternalHosts().size).toBe(0);
  });

  it("normalizza nome e porta e scarta le voci senza porta valida", () => {
    process.env["APP_INTERNAL_HOSTS"] = " Casello-API:3000 , localhost.:3000,senza-porta,host:99999,[FD00::1]:8080";
    expect([...appInternalHosts()].sort()).toEqual(["[fd00::1]:8080", "casello-api:3000", "localhost:3000"]);
  });

  it("restituisce le voci scartate, senza contare quelle vuote", () => {
    expect(discardedInternalHosts()).toEqual([]);
    process.env["APP_INTERNAL_HOSTS"] = "";
    expect(discardedInternalHosts()).toEqual([]);
    process.env["APP_INTERNAL_HOSTS"] = "casello-api:3000, ,thehubup-api,localhost,host:99999,http://x:80,";
    expect(discardedInternalHosts()).toEqual(["thehubup-api", "localhost", "host:99999", "http://x:80"]);
  });
});

describe("checkAppAddress", () => {
  it.each([
    "http://127.0.0.1:3000",
    "http://2130706433/",
    "http://0x7f000001/",
    "http://[::1]:3000/",
    "http://[::ffff:127.0.0.1]/",
    "http://169.254.169.254/latest",
    "http://10.0.0.5/",
    "http://metadata.google.internal/",
    "http://casello-api:3000/",
    "http://foo.internal/",
    "http://foo.local/",
    "http://app.localhost/",
  ])("rifiuta %s senza host interni né deroga", (raw) => {
    expect(checkAppAddress(raw)).toBe(NOT_ALLOWED);
  });

  it("ammette un host pubblico e localhost:3000 di default", () => {
    expect(checkAppAddress("https://hubup.fantamister.cloud")).toBeNull();
    expect(checkAppAddress("https://8.8.8.8/api")).toBeNull();
    expect(checkAppAddress("http://localhost:3000")).toBeNull();
    expect(checkAppAddress("http://localhost:3001")).toBe(NOT_ALLOWED);
    expect(checkAppAddress("http://localhost/")).toBe(NOT_ALLOWED);
  });

  it("usa APP_INTERNAL_HOSTS con confronto esatto su nome e porta", () => {
    process.env["APP_INTERNAL_HOSTS"] = "casello-api:3000,localhost:3000";
    expect(checkAppAddress("http://casello-api:3000/api")).toBeNull();
    expect(checkAppAddress("http://casello-api:3001/")).toBe(NOT_ALLOWED);
    expect(checkAppAddress("http://LOCALHOST:3000")).toBeNull();
    expect(checkAppAddress("http://localhost.:3000")).toBeNull();
  });

  it("usa la porta effettiva 80/443 quando l'indirizzo non la dice", () => {
    process.env["APP_INTERNAL_HOSTS"] = "interno:80,sicuro:443";
    expect(checkAppAddress("http://interno/")).toBeNull();
    expect(checkAppAddress("https://interno/")).toBe(NOT_ALLOWED);
    expect(checkAppAddress("https://sicuro/")).toBeNull();
  });

  it("con APP_INTERNAL_HOSTS vuota rifiuta anche localhost:3000", () => {
    process.env["APP_INTERNAL_HOSTS"] = "";
    expect(checkAppAddress("http://localhost:3000")).toBe(NOT_ALLOWED);
  });

  it("la deroga dei test ammette il loopback solo fuori produzione", () => {
    process.env["CASELLO_TEST_ALLOW_LOOPBACK"] = "1";
    expect(checkAppAddress("http://127.0.0.1:4567")).toBeNull();
    expect(checkAppAddress("http://10.0.0.5/")).toBe(NOT_ALLOWED);
    process.env["NODE_ENV"] = "production";
    expect(checkAppAddress("http://127.0.0.1:4567")).toBe(NOT_ALLOWED);
  });

  it("un indirizzo non valido dà il messaggio di parseAppBaseUrl", () => {
    expect(checkAppAddress("ftp://example.com")).toMatch(/^indirizzo dell'app non valido/);
  });
});

type LookupCb = (err: Error | null, address?: unknown, family?: number) => void;

function fakeResolver(table: Record<string, string[]>) {
  return async (host: string): Promise<dns.LookupAddress[]> =>
    (table[host] ?? []).map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
}

function runLookup(
  lookup: ReturnType<typeof appLookup>,
  host: string,
  options: dns.LookupOptions & { port?: number },
): Promise<{ err: Error | null; address?: unknown; family?: number }> {
  return new Promise((resolve) => {
    lookup(host, options, ((err, address, family) => resolve({ err, address, family })) as LookupCb);
  });
}

describe("appLookup", () => {
  const resolver = fakeResolver({
    "evil.example": ["127.0.0.1"],
    "good.example": ["93.184.216.34"],
    "mixed.example": ["93.184.216.34", "10.0.0.1"],
    "casello-api": ["172.18.0.4"],
  });

  it("rifiuta un nome che risolve verso il loopback", async () => {
    const r = await runLookup(appLookup(resolver), "evil.example", { port: 443 });
    expect(r.err).toBeInstanceOf(AppNetworkError);
    expect(r.err?.message).toBe(NOT_ALLOWED);
  });

  it("rifiuta se anche un solo indirizzo non è pubblico", async () => {
    const r = await runLookup(appLookup(resolver), "mixed.example", { port: 443, all: true });
    expect(r.err).toBeInstanceOf(AppNetworkError);
  });

  it("ammette un indirizzo pubblico e lo consegna al socket", async () => {
    const one = await runLookup(appLookup(resolver), "good.example", { port: 443 });
    expect(one.err).toBeNull();
    expect(one.address).toBe("93.184.216.34");
    expect(one.family).toBe(4);
    const all = await runLookup(appLookup(resolver), "good.example", { port: 443, all: true });
    expect(all.address).toEqual([{ address: "93.184.216.34", family: 4 }]);
  });

  it("ammette un host interno di APP_INTERNAL_HOSTS sulla sua porta", async () => {
    process.env["APP_INTERNAL_HOSTS"] = "casello-api:3000";
    const ok = await runLookup(appLookup(resolver), "casello-api", { port: 3000 });
    expect(ok.err).toBeNull();
    expect(ok.address).toBe("172.18.0.4");
    const otherPort = await runLookup(appLookup(resolver), "casello-api", { port: 3001 });
    expect(otherPort.err).toBeInstanceOf(AppNetworkError);
  });

  it("rifiuta un nome che non risolve", async () => {
    const r = await runLookup(appLookup(resolver), "sconosciuto.example", { port: 443 });
    expect(r.err).toBeInstanceOf(AppNetworkError);
  });
});

describe("appFetch", () => {
  let server: http.Server;
  let port = 0;

  beforeAll(async () => {
    server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("rifiuta un IP letterale di loopback senza deroga", async () => {
    await expect(appFetch(`http://127.0.0.1:${port}/`)).rejects.toBeInstanceOf(AppNetworkError);
  });

  it("rifiuta localhost su una porta non interna senza deroga", async () => {
    await expect(appFetch(`http://localhost:${port}/`)).rejects.toBeInstanceOf(AppNetworkError);
  });

  it("con la deroga dei test risponde", async () => {
    process.env["CASELLO_TEST_ALLOW_LOOPBACK"] = "1";
    const res = await appFetch(`http://127.0.0.1:${port}/`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
  });

  it("ammette un host:porta di APP_INTERNAL_HOSTS anche se risolve al loopback", async () => {
    process.env["APP_INTERNAL_HOSTS"] = `localhost:${port}`;
    const res = await appFetch(`http://localhost:${port}/`);
    expect(res.status).toBe(200);
    await res.text();
  });
});
