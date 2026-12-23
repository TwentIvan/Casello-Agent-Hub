import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const MIGRATION = "../../../docs/migrations/2026-12-22-organizzazioni.sql";
const POST = "../../../docs/migrations/2026-12-22-organizzazioni-post.sql";

// Lo schema dei test contiene già la parte strutturale della migrazione: la si toglie per riprodurre il database di produzione
function schemaBeforeOrganizations(): string {
  const schema = read("../../../docs/schema-casello.sql");
  const cut = schema.indexOf("\n-- Organizzazioni (docs/migrations/2026-12-22-organizzazioni.sql)");
  expect(cut).toBeGreaterThan(0);
  return schema.slice(0, cut);
}

type Overrides = Record<string, string>;

// Inserisce una riga con valori fittizi per le colonne NOT NULL senza default (chiavi esterne escluse con session_replication_role)
async function insertDummy(db: PGlite, table: string, overrides: Overrides = {}): Promise<void> {
  const cols = await db.query<{ column_name: string; data_type: string; udt_name: string }>(
    `SELECT column_name, data_type, udt_name FROM information_schema.columns
     WHERE table_name = $1 AND is_nullable = 'NO' AND column_default IS NULL`,
    [table],
  );
  const names: string[] = [];
  const values: string[] = [];
  for (const c of cols.rows) {
    names.push(`"${c.column_name}"`);
    if (overrides[c.column_name] !== undefined) {
      values.push(overrides[c.column_name]!);
      continue;
    }
    switch (c.data_type) {
      case "integer":
      case "bigint":
      case "numeric":
        values.push("1");
        break;
      case "boolean":
        values.push("false");
        break;
      case "jsonb":
        values.push("'{}'::jsonb");
        break;
      case "ARRAY":
        values.push("'{}'");
        break;
      case "USER-DEFINED": {
        const e = await db.query<{ enumlabel: string }>(
          "SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = $1 ORDER BY e.enumsortorder LIMIT 1",
          [c.udt_name],
        );
        values.push(`'${e.rows[0]!.enumlabel}'`);
        break;
      }
      default:
        if (c.data_type.startsWith("timestamp")) values.push("now()");
        else values.push(`'x${table}'`);
    }
  }
  // Override anche per colonne con default (es. `kind`)
  for (const [k, v] of Object.entries(overrides)) {
    if (!names.includes(`"${k}"`)) {
      names.push(`"${k}"`);
      values.push(v);
    }
  }
  await db.exec(`INSERT INTO "${table}" (${names.join(", ")}) VALUES (${values.join(", ")})`);
}

const ORG_TABLES = [
  "apps",
  "skills",
  "team_templates",
  "github_installations",
  "api_tokens",
  "oauth_grants",
  "team_instances",
  "runs",
  "pending_actions",
  "agent_triggers",
  "analyses",
  "bug_reports",
  "audit_events",
];

it("migrazione 2026-12-22-organizzazioni: organizzazione iniziale, appartenenze, unicità per organizzazione, idempotente", async () => {
  const db = new PGlite();
  await db.exec(schemaBeforeOrganizations());
  await db.exec("SET session_replication_role = replica");
  await db.exec("INSERT INTO users (email) VALUES ('a@example.com'), ('b@example.com')");
  for (const t of ORG_TABLES) {
    const overrides: Overrides = {};
    if (t === "skills") overrides.code = "'uno'";
    if (t === "team_templates") overrides.name = "'Modello'";
    if (t === "agent_triggers") { overrides.kind = "'webhook'"; overrides.secret_hash = "'h'"; }
    if (t === "pending_actions") overrides.kind = "'plan'";
    await insertDummy(db, t, overrides);
  }
  // Un account AI personale e uno senza proprietario (vecchio gateway): restano senza organizzazione
  await insertDummy(db, "providers", { slug: "'p'" });
  await insertDummy(db, "ai_accounts", { user_id: "(SELECT min(id) FROM users)", provider: "'p'" });
  await db.exec("SET session_replication_role = origin");

  await db.exec(read(MIGRATION));
  await db.exec(read(MIGRATION));

  const orgs = await db.query<{ id: number; name: string; slug: string }>("SELECT id, name, slug FROM organizations");
  expect(orgs.rows).toHaveLength(1);
  expect(orgs.rows[0]).toMatchObject({ name: "Fantamister", slug: "fantamister" });
  const orgId = orgs.rows[0]!.id;

  for (const t of ORG_TABLES) {
    const r = await db.query<{ n: string }>(`SELECT count(*) AS n FROM "${t}" WHERE organization_id IS DISTINCT FROM ${orgId}`);
    expect(Number(r.rows[0]!.n), t).toBe(0);
    const total = await db.query<{ n: string }>(`SELECT count(*) AS n FROM "${t}"`);
    expect(Number(total.rows[0]!.n), t).toBeGreaterThan(0);
  }
  const accounts = await db.query<{ user_id: number | null; organization_id: number | null }>("SELECT user_id, organization_id FROM ai_accounts");
  expect(accounts.rows).toHaveLength(1);
  expect(accounts.rows[0]!.user_id).not.toBeNull();
  expect(accounts.rows[0]!.organization_id).toBeNull();

  const members = await db.query<{ role: string }>("SELECT role FROM organization_members WHERE organization_id = $1", [orgId]);
  expect(members.rows).toHaveLength(2);
  expect(members.rows.every((m) => m.role === "member")).toBe(true);

  // skills.code: lo stesso codice in due organizzazioni è ammesso, nella stessa no
  await db.exec("INSERT INTO organizations (name, slug) VALUES ('Altra', 'altra')");
  const other = (await db.query<{ id: number }>("SELECT id FROM organizations WHERE slug = 'altra'")).rows[0]!.id;
  const skill = (extra: number) =>
    db.exec(`INSERT INTO skills (code, name, kind, organization_id) VALUES ('uno', 'S', 'casello', ${extra})`);
  await skill(other);
  await expect(skill(other)).rejects.toThrow();
  await expect(skill(orgId)).rejects.toThrow();

  // Gli account AI: esattamente uno tra utente e organizzazione
  await expect(db.exec("INSERT INTO ai_accounts (name, provider, base_url) VALUES ('n', 'p', 'https://p')")).rejects.toThrow();
  await expect(
    db.exec(`INSERT INTO ai_accounts (name, provider, base_url, user_id, organization_id) VALUES ('n', 'p', 'https://p', 1, ${orgId})`),
  ).rejects.toThrow();
  await db.exec(`INSERT INTO ai_accounts (name, provider, base_url, organization_id) VALUES ('n', 'p', 'https://p', ${orgId})`);

  // Indici su organization_id delle copie (elenchi filtrati con orgScope)
  const indexes = await db.query<{ tablename: string; indexname: string; indexdef: string }>(
    "SELECT tablename, indexname, indexdef FROM pg_indexes WHERE indexname LIKE '%_organization_idx'",
  );
  for (const t of ["runs", "pending_actions", "audit_events", "analyses", "team_instances", "agent_triggers", "bug_reports"]) {
    const idx = indexes.rows.find((i) => i.indexname === `${t}_organization_idx`);
    expect(idx?.tablename, t).toBe(t);
    expect(idx?.indexdef, t).toContain("(organization_id)");
  }

  // Il valore nuovo dell'enum della coda
  const kinds = await db.query<{ enumlabel: string }>("SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = 'pending_action_kind'");
  expect(kinds.rows.map((k) => k.enumlabel)).toContain("catalog_change");
  await db.close();
});

it("script -post: si ferma se resta una riga senza organizzazione, poi mette NOT NULL e libera il nome dei modelli", async () => {
  const db = new PGlite();
  await db.exec(schemaBeforeOrganizations());
  await db.exec(read(MIGRATION));
  // Dati senza organizzazione, scritti dopo la migrazione: lo script deve rifiutarsi
  await db.exec("INSERT INTO skills (code, name, kind) VALUES ('orfana', 'S', 'casello')");
  await expect(db.exec(read(POST))).rejects.toThrow(/senza organizzazione/);
  await db.exec("UPDATE skills SET organization_id = (SELECT min(id) FROM organizations)");
  await db.exec(read(POST));
  const nullable = await db.query<{ is_nullable: string }>(
    "SELECT is_nullable FROM information_schema.columns WHERE table_name = 'apps' AND column_name = 'organization_id'",
  );
  expect(nullable.rows[0]!.is_nullable).toBe("NO");
  // Stesso nome di modello in due organizzazioni, dopo lo script
  await db.exec("INSERT INTO organizations (name, slug) VALUES ('Altra', 'altra')");
  await db.exec("INSERT INTO team_templates (name, organization_id) VALUES ('M', 1), ('M', 2)");
  await db.close();
});
