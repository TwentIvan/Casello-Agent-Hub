import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db, pool, aiAccountsTable, aiModelsTable, appsTable, usersTable } from "@workspace/db";
import { encryptSecret } from "../lib/secrets";
import { asMember, devOrganizationId } from "../../test/org-fixtures";
import { ORG_MESSAGES } from "../lib/org/messages";

// Route delle squadre (istanze) sull'app completa senza login (AUTH_DISABLED=true)

process.env["CASELLO_SECRET_KEY"] ??= "e".repeat(64);
const ENV_KEYS = ["AUTH_DISABLED", "ALLOWED_EMAILS"] as const;
const saved: Record<string, string | undefined> = {};

let base: string;
let server: http.Server;
let createApiToken: typeof import("../lib/api-tokens").createApiToken;
let modelId: number;
let userId: number;
let appId: number;

function listen(s: http.Server): Promise<number> {
  return new Promise((resolve) => s.listen(0, "127.0.0.1", () => resolve((s.address() as AddressInfo).port)));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function api(method: string, path: string, body?: unknown, token?: string): Promise<{ status: number; text: string; json: any }> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers["authorization"] = `Bearer ${token}`;
  const res = await fetch(`${base}/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, text, json: text ? JSON.parse(text) : undefined };
}

const role = (over: Record<string, unknown> = {}) => ({
  key: "capo",
  name: "Capo",
  task: "",
  isLead: true,
  runsOn: "cloud",
  aiModelId: modelId,
  tools: [],
  skills: [],
  localSkills: [],
  ...over,
});

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env["AUTH_DISABLED"] = "true";
  process.env["ALLOWED_EMAILS"] = "dev@localhost";
  const { default: app } = await import("../app");
  ({ createApiToken } = await import("../lib/api-tokens"));
  server = http.createServer(app);
  base = `http://127.0.0.1:${await listen(server)}`;
});

afterAll(async () => {
  server.closeAllConnections?.();
  await new Promise<void>((r) => server.close(() => r()));
  await pool.query("TRUNCATE team_templates, team_instances, apps, ai_accounts, users RESTART IDENTITY CASCADE");
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  await pool.query("TRUNCATE team_templates, team_instances, apps, ai_accounts, users RESTART IDENTITY CASCADE");
  const me = await api("GET", "/auth/me");
  expect(me.status, me.text).toBe(200);
  const [u] = await db.select().from(usersTable);
  userId = u!.id;
  const [account] = await db
    .insert(aiAccountsTable)
    .values({ userId, name: "A", provider: "custom", baseUrl: "https://llm.example.com/v1", apiKeyEnc: encryptSecret("sk-test"), status: "ok" })
    .returning();
  const [model] = await db.insert(aiModelsTable).values({ accountId: account!.id, modelId: "m1", displayName: "M1" }).returning();
  modelId = model!.id;
  const [app] = await db.insert(appsTable).values({ name: "The Hub Up", slug: "hub-up", baseUrl: "https://a.example.com", organizationId: await devOrganizationId() }).returning();
  appId = app!.id;
});

describe("route delle squadre", () => {
  it("crea da zero, cerca, salva, chiude e rifiuta il salvataggio dopo la chiusura", async () => {
    const created = await api("POST", "/team-instances", { name: "Squadra", ref: { appId, type: "wi", id: "1174" }, roles: [role()] });
    expect(created.status, created.text).toBe(201);
    expect(created.json).toMatchObject({ status: "draft", template: null, ref: { appName: "The Hub Up", id: "1174" } });
    const id = created.json.id;

    const found = await api("GET", `/team-instances?appId=${appId}&refType=wi&refId=1174`);
    expect(found.json.map((i: { id: number }) => i.id)).toEqual([id]);

    // Il salvataggio non attiva: si usa POST …/activate
    const activateViaPut = await api("PUT", `/team-instances/${id}`, { name: "Squadra 2", status: "active", roles: [role()], localSkills: [] });
    expect(activateViaPut.status).toBe(400);
    expect(activateViaPut.json.error).toBe("usa Attiva per avviare la squadra");
    expect((await api("POST", `/team-instances/${id}/activate`)).status).toBe(200);

    const put = await api("PUT", `/team-instances/${id}`, {
      name: "Squadra 2",
      status: "active",
      roles: [role({ localSkills: ["spec.uno"] })],
      localSkills: [{ code: "spec.uno", name: "Uno", kind: "casello", content: "ok" }],
    });
    expect(put.status, put.text).toBe(200);
    expect(put.json).toMatchObject({ name: "Squadra 2", status: "active", localSkills: [{ code: "spec.uno" }] });
    const backToDraft = await api("PUT", `/team-instances/${id}`, { name: "Squadra 2", status: "draft", roles: [role()], localSkills: [] });
    expect(backToDraft.status).toBe(409);
    expect(backToDraft.json.error).toBe("una squadra attiva non torna in bozza: chiudila");

    expect((await api("GET", `/team-instances/${id}`)).status).toBe(200);
    expect((await api("POST", `/team-instances/${id}/close`)).json.status).toBe("closed");
    const after = await api("PUT", `/team-instances/${id}`, { name: "X", roles: [role()], localSkills: [] });
    expect(after.status).toBe(409);
    expect(after.json.error).toBe("squadra chiusa");
    expect((await api("PUT", `/team-instances/${id}`, { name: "X", status: "closed", roles: [role()], localSkills: [] })).status).toBe(400);
  });

  it("errori: app inesistente 400, modello archiviato 409, non trovata 404, corpo non valido 400", async () => {
    const bad = await api("POST", "/team-instances", { name: "S", ref: { appId: 9999, type: "wi", id: "1" }, roles: [role()] });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toBe("app di riferimento inesistente");
    expect((await api("POST", "/team-instances", { name: "S", ref: { appId, type: "NO!", id: "1" }, roles: [role()] })).status).toBe(400);
    expect((await api("POST", "/team-instances", { name: "S", templateId: 9999, ref: { appId, type: "wi", id: "1" } })).status).toBe(404);
    expect((await api("GET", "/team-instances/9999")).status).toBe(404);
    expect((await api("POST", "/team-instances/9999/close")).status).toBe(404);
  });

  it("da modello: archiviato dopo la copia → 409", async () => {
    const t = await api("POST", "/team-templates", {
      name: "Mod",
      roles: [{ key: "capo", name: "Capo", task: "", isLead: true, runsOn: "cloud", aiModelId: modelId, tools: [], skills: [] }],
    });
    expect(t.status, t.text).toBe(201);
    const inst = await api("POST", "/team-instances", { name: "S", templateId: t.json.id, ref: { appId, type: "wi", id: "1" } });
    expect(inst.status, inst.text).toBe(201);
    expect(inst.json.template).toMatchObject({ name: "Mod", version: 1 });
    await api("DELETE", `/team-templates/${t.json.id}`);
    const again = await api("POST", "/team-instances", { name: "S2", templateId: t.json.id, ref: { appId, type: "wi", id: "1" } });
    expect(again.status).toBe(409);
    expect(again.json.error).toBe("modello archiviato");
  });

  it("aggiornamenti: elenco, applicazione, id ripetuti 400, voce non valida 409, chiusa 409", async () => {
    const r = { key: "capo", name: "Capo", task: "", isLead: true, runsOn: "cloud", aiModelId: modelId, tools: [], skills: [] };
    const t = await api("POST", "/team-templates", { name: "Mod", roles: [r] });
    const inst = await api("POST", "/team-instances", { name: "S", templateId: t.json.id, ref: { appId, type: "wi", id: "1" } });
    expect((await api("GET", `/team-instances/${inst.json.id}/updates`)).json).toEqual({ items: [] });
    await api("PUT", `/team-templates/${t.json.id}`, { name: "Mod", roles: [{ ...r, task: "Nuovo" }] });
    const list = await api("GET", `/team-instances/${inst.json.id}/updates`);
    expect(list.status, list.text).toBe(200);
    expect(list.json.items).toEqual([
      { id: "role_changed:capo:task", type: "role_changed", roleKey: "capo", roleName: "Capo", field: "task", from: "", to: "Nuovo" },
    ]);
    const path = `/team-instances/${inst.json.id}/updates/apply`;
    expect((await api("POST", path, { ids: ["role_changed:capo:task", "role_changed:capo:task"] })).status).toBe(400);
    expect((await api("POST", path, { ids: [] })).status).toBe(400);
    const stale = await api("POST", path, { ids: ["role_changed:capo:name"] });
    expect(stale.status).toBe(409);
    expect(stale.json.error).toBe("aggiornamenti cambiati: ricarica");
    const applied = await api("POST", path, { ids: ["role_changed:capo:task"] });
    expect(applied.status, applied.text).toBe(200);
    expect(applied.json).toMatchObject({ template: { version: 2 }, roles: [{ task: "Nuovo" }] });
    await api("POST", `/team-instances/${inst.json.id}/close`);
    const closed = await api("GET", `/team-instances/${inst.json.id}/updates`);
    expect(closed.status).toBe(409);
    expect(closed.json.error).toBe("squadra chiusa");
  });

  it("GET readiness: 200 con lo schema, squadra chiusa 409, inesistente 404", async () => {
    const ref = { appId, type: "wi", id: "1" };
    const inst = await api("POST", "/team-instances", { name: "S", ref, roles: [role()] });
    const ok = await api("GET", `/team-instances/${inst.json.id}/readiness`);
    expect(ok.status, ok.text).toBe(200);
    expect(ok.json).toEqual({ roles: [] });
    expect((await api("GET", "/team-instances/99999/readiness")).status).toBe(404);
    await api("POST", `/team-instances/${inst.json.id}/close`);
    const closed = await api("GET", `/team-instances/${inst.json.id}/readiness`);
    expect(closed.status).toBe(409);
    expect(closed.json.error).toBe("squadra chiusa");
  });

  it("strumenti o skill ripetuti in un ruolo → 400 e non si salva nulla (creazione e salvataggio)", async () => {
    const ref = { appId, type: "wi", id: "1" };
    const tools = await api("POST", "/team-instances", { name: "S", ref, roles: [role({ tools: [1, 1] })] });
    expect(tools).toMatchObject({ status: 400 });
    expect(tools.json.error).toBe("strumenti ripetuti nel ruolo Capo");
    const skills = await api("POST", "/team-instances", { name: "S", ref, roles: [role({ skills: [{ code: "a.b", version: 1 }, { code: "a.b", version: 1 }] })] });
    expect(skills.json.error).toBe("skill ripetute nel ruolo Capo");
    const locals = await api("POST", "/team-instances", { name: "S", ref, roles: [role({ localSkills: ["x.y", "x.y"] })] });
    expect(locals.json.error).toBe("skill ripetute nel ruolo Capo");
    expect((await api("GET", "/team-instances")).json).toEqual([]);

    const ok = await api("POST", "/team-instances", { name: "S", ref, roles: [role()] });
    const put = await api("PUT", `/team-instances/${ok.json.id}`, { name: "S2", roles: [role({ tools: [3, 3] })], localSkills: [] });
    expect(put).toMatchObject({ status: 400 });
    expect(put.json.error).toBe("strumenti ripetuti nel ruolo Capo");
    expect((await api("GET", `/team-instances/${ok.json.id}`)).json).toMatchObject({ name: "S" });
    expect((await api("GET", "/team-instances")).status).toBe(200);
  });

  it("elimina app: se è il lavoro di riferimento di una squadra → 409 e l'app resta", async () => {
    const made = await api("POST", "/team-instances", { name: "S", ref: { appId, type: "wi", id: "1" }, roles: [role()] });
    expect(made.status, made.text).toBe(201);
    const blocked = await api("DELETE", `/apps/${appId}`);
    expect(blocked.status).toBe(409);
    expect(blocked.json.error).toBe("l'app è il lavoro di riferimento di 1 squadre");
    expect((await api("GET", `/apps/${appId}`)).status).toBe(200);
    await pool.query("DELETE FROM team_instances");
    expect((await api("DELETE", `/apps/${appId}`)).status).toBe(204);
  });

  it("squadra per i bug: una sola non chiusa per App (409 col nome), libera dopo la chiusura", async () => {
    const mk = async (name: string) => {
      const made = await api("POST", "/team-instances", { name, ref: { appId, type: "wi", id: name }, roles: [role()] });
      expect(made.status, made.text).toBe(201);
      expect(made.json.bugTeam).toBe(false);
      return made.json.id as number;
    };
    const first = await mk("Prima");
    const second = await mk("Seconda");
    const save = (id: number, name: string, bugTeam?: boolean) =>
      api("PUT", `/team-instances/${id}`, { name, roles: [role()], localSkills: [], ...(bugTeam === undefined ? {} : { bugTeam }) });

    const ok = await save(first, "Prima", true);
    expect(ok.status, ok.text).toBe(200);
    expect(ok.json.bugTeam).toBe(true);
    // Omesso = invariato
    expect((await save(first, "Prima")).json.bugTeam).toBe(true);
    const taken = await save(second, "Seconda", true);
    expect(taken.status).toBe(409);
    expect(taken.json.error).toBe("l'App ha già una squadra per i bug: Prima");
    expect((await api("GET", `/team-instances/${second}`)).json.bugTeam).toBe(false);

    expect((await api("POST", `/team-instances/${first}/close`)).status).toBe(200);
    const after = await save(second, "Seconda", true);
    expect(after.status, after.text).toBe(200);
    expect(after.json.bugTeam).toBe(true);
    expect((await save(second, "Seconda", false)).json.bugTeam).toBe(false);
  });

  it("con un token: GET con api:read, scrittura solo con api:write", async () => {
    const rt = (await createApiToken(await asMember(userId), "lettura", 30, ["api:read"])).token;
    const wt = (await createApiToken(await asMember(userId), "scrittura", 30, ["api:write"])).token;
    const body = { name: "S", ref: { appId, type: "wi", id: "1" }, roles: [role()] };
    expect((await api("GET", "/team-instances", undefined, rt)).status).toBe(200);
    expect((await api("POST", "/team-instances", body, rt)).status).toBe(403);
    expect((await api("POST", "/team-instances", body, wt)).status).toBe(201);
  });
});

describe("concessione del merge: solo l'utente", () => {
  const DENIED = "il token non ha l'ambito per questa operazione: solo l'utente concede il merge a un ruolo";
  const dev = (over: Record<string, unknown> = {}) => role({ key: "dev", name: "Sviluppo", isLead: false, ...over });
  const body = (roles: unknown[]) => ({ name: "Squadra", roles, localSkills: [] });
  const agentToken = async () => (await createApiToken(await asMember(userId), "Agente", 30, ["agent"])).token;

  beforeEach(async () => {
    // Un ruolo con il codice vuole l'App collegata a GitHub tramite installazione
    await pool.query("UPDATE apps SET source_type = 'github', source_repo = 'acme/app', source_installation_id = 77 WHERE id = $1", [appId]);
  });

  it("PUT della squadra: con il token d'agente un ruolo non riceve il merge; l'utente sì", async () => {
    const created = await api("POST", "/team-instances", { name: "Squadra", ref: { appId, type: "wi", id: "1" }, roles: [role(), dev({ code: "write" })] });
    expect(created.status, created.text).toBe(201);
    const id = created.json.id;
    const token = await agentToken();

    const denied = await api("PUT", `/team-instances/${id}`, body([role(), dev({ code: "merge" })]), token);
    expect(denied.status, denied.text).toBe(403);
    expect(denied.json.error).toBe(DENIED);
    // Anche sul capo
    expect((await api("PUT", `/team-instances/${id}`, body([role({ code: "merge" }), dev({ code: "write" })]), token)).status).toBe(403);
    expect((await api("GET", `/team-instances/${id}`)).json.roles.map((r: { code?: string }) => r.code ?? "none")).toEqual(["none", "write"]);
    // Il resto lo salva
    expect((await api("PUT", `/team-instances/${id}`, body([role(), dev({ code: "write", name: "Sviluppatore" })]), token)).status).toBe(200);

    const granted = await api("PUT", `/team-instances/${id}`, body([role(), dev({ code: "merge" })]));
    expect(granted.status, granted.text).toBe(200);
    // Un ruolo che il merge l'aveva già lo tiene anche in un salvataggio dell'agente
    const kept = await api("PUT", `/team-instances/${id}`, body([role(), dev({ code: "merge", name: "Sviluppo e merge" })]), token);
    expect(kept.status, kept.text).toBe(200);
    // Ma non lo riceve un ruolo nuovo, né un ruolo rinominato di chiave
    const other = await api("PUT", `/team-instances/${id}`, body([role(), dev({ code: "merge" }), dev({ key: "dev2", name: "Altro", code: "merge" })]), token);
    expect(other.status).toBe(403);
  });

  it("creazione: con il token d'agente niente squadra con un ruolo che unisce, né da zero né da un modello", async () => {
    const token = await agentToken();
    const ref = { appId, type: "wi", id: "2" };
    const fromScratch = await api("POST", "/team-instances", { name: "S", ref, roles: [role(), dev({ code: "merge" })] }, token);
    expect(fromScratch.status, fromScratch.text).toBe(403);
    expect(fromScratch.json.error).toBe(DENIED);

    const tpl = await api("POST", "/team-templates", { name: "Con merge", roles: [role(), dev({ code: "merge" })] });
    expect(tpl.status, tpl.text).toBe(201);
    expect((await api("POST", "/team-instances", { name: "S", ref, templateId: tpl.json.id }, token)).status).toBe(403);
    // L'utente la crea; l'agente crea le squadre senza merge
    expect((await api("POST", "/team-instances", { name: "S", ref, templateId: tpl.json.id })).status).toBe(201);
    expect((await api("POST", "/team-instances", { name: "S2", ref, roles: [role(), dev({ code: "write" })] }, token)).status).toBe(201);
  });

  it("aggiornamenti dal modello: con il token d'agente non si applica quello che dà il merge", async () => {
    const tpl = await api("POST", "/team-templates", { name: "Modello", roles: [role(), dev({ code: "write" })] });
    const inst = await api("POST", "/team-instances", { name: "S", ref: { appId, type: "wi", id: "3" }, templateId: tpl.json.id });
    expect(inst.status, inst.text).toBe(201);
    // L'utente cambia il modello: lo sviluppatore unisce, e c'è un ruolo nuovo che unisce
    const saved = await api("PUT", `/team-templates/${tpl.json.id}`, {
      name: "Modello",
      roles: [role(), dev({ code: "merge", name: "Sviluppo 2" }), dev({ key: "rel", name: "Rilascio", code: "merge" })],
    });
    expect(saved.status, saved.text).toBe(200);
    const updates = (await api("GET", `/team-instances/${inst.json.id}/updates`)).json.items as { id: string }[];
    const ids = updates.map((u) => u.id);
    expect(ids).toEqual(expect.arrayContaining(["role_changed:dev:code", "role_changed:dev:name", "role_added:rel"]));
    const token = await agentToken();
    for (const id of ["role_changed:dev:code", "role_added:rel"]) {
      const res = await api("POST", `/team-instances/${inst.json.id}/updates/apply`, { ids: [id] }, token);
      expect(res.status, id).toBe(403);
      expect(res.json.error).toBe(DENIED);
    }
    expect((await api("POST", `/team-instances/${inst.json.id}/updates/apply`, { ids: ["role_changed:dev:name"] }, token)).status).toBe(200);
    expect((await api("POST", `/team-instances/${inst.json.id}/updates/apply`, { ids: ["role_changed:dev:code"] })).status).toBe(200);
  });

  it("modelli di squadra: il token d'agente non li scrive (propone) e non propone un ruolo nuovo che unisce", async () => {
    const token = await agentToken();
    // Scrittura diretta sui cataloghi: solo l'admin (spec organizzazioni §6.5), anche senza merge
    const created = await api("POST", "/team-templates", { name: "M", roles: [role(), dev({ code: "write" })] }, token);
    expect(created.status, created.text).toBe(403);
    expect(created.json.error).toBe(ORG_MESSAGES.catalogAdminOnly);
    // Le proposte vanno agli admin (qui l'utente stesso del token)
    const propose = (method: string, path: string, payload: unknown) =>
      api("POST", "/catalog-proposals", { method, path, body: payload, summary: "Modello" }, token);
    const merge = await propose("POST", "/team-templates", { name: "M", roles: [role(), dev({ code: "merge" })] });
    expect(merge.status, merge.text).toBe(403);
    expect(merge.json.error).toBe(DENIED);
    expect((await propose("POST", "/team-templates", { name: "M", roles: [role(), dev({ code: "write" })] })).status).toBe(201);
    const tpl = await api("POST", "/team-templates", { name: "M", roles: [role(), dev({ code: "write" })] });
    expect(tpl.status, tpl.text).toBe(201);
    expect((await propose("PUT", `/team-templates/${tpl.json.id}`, { name: "M", roles: [role(), dev({ code: "merge" })] })).status).toBe(403);
    expect((await api("PUT", `/team-templates/${tpl.json.id}`, { name: "M", roles: [role(), dev({ code: "merge" })] })).status).toBe(200);
    // Un ruolo che il merge l'aveva già lo tiene anche in una proposta dell'agente
    expect((await propose("PUT", `/team-templates/${tpl.json.id}`, { name: "M2", roles: [role(), dev({ code: "merge" })] })).status).toBe(201);
  });
});
