// App ospite del pannello incorporato: il token `embed` raggiunge solo l'App il cui `base_url` ha l'origine del suo client,
// cercata sempre dentro l'organizzazione del collegamento (`base_url` non è unico tra organizzazioni: un'App con la stessa
// origine in un'altra organizzazione non deve mai spostare il pannello).

import type { Request } from "express";
import { db, appsTable, type App } from "@workspace/db";
import { and, asc, eq } from "drizzle-orm";
import { HttpError } from "../ai/node-account";

export const HOST_APP_NOT_FOUND = "App non trovata";
/** App di Botcave stessa: quella di default senza `slug` (come `DEFAULT_LEAD_APP_SLUG` di `product-leads.ts`). */
export const DEFAULT_HOST_APP_SLUG = "casello";

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** Prima App (per id) dell'organizzazione con `base_url` di quell'origine, altrimenti null. */
export async function embedHostApp(origin: string, organizationId: number): Promise<App | null> {
  const apps = await db
    .select({ id: appsTable.id, baseUrl: appsTable.baseUrl })
    .from(appsTable)
    .where(eq(appsTable.organizationId, organizationId))
    .orderBy(asc(appsTable.id));
  const found = apps.find((a) => originOf(a.baseUrl) === origin);
  if (!found) return null;
  const [app] = await db.select().from(appsTable).where(eq(appsTable.id, found.id)).limit(1);
  return app ?? null;
}

/**
 * Prima App (per id) con `base_url` di quell'origine in qualunque organizzazione: solo per il nome da mostrare (client OAuth
 * `embed`, `GET /api/embed/config`), mai per decidere organizzazione o accesso.
 */
export async function anyAppWithOrigin(origin: string): Promise<App | null> {
  const apps = await db.select({ id: appsTable.id, baseUrl: appsTable.baseUrl }).from(appsTable).orderBy(asc(appsTable.id));
  const found = apps.find((a) => originOf(a.baseUrl) === origin);
  if (!found) return null;
  const [app] = await db.select().from(appsTable).where(eq(appsTable.id, found.id)).limit(1);
  return app ?? null;
}

/**
 * App su cui lavora la richiesta. Con il pannello incorporato è sempre l'App ospite del client nell'organizzazione del
 * collegamento (uno `slug` diverso → 404);
 * altrimenti l'App con quello `slug`, senza `slug` l'App `casello`, solo nell'organizzazione della richiesta (spec
 * organizzazioni §6.2). `HttpError` 404 «App non trovata» se non esiste o è di un'altra organizzazione.
 */
export async function requireHostApp(req: Request, slug: string | undefined): Promise<App> {
  const auth = req.auth;
  if (auth?.kind === "token" && auth.via === "embed") {
    const app = auth.embedOrigin === undefined ? null : await embedHostApp(auth.embedOrigin, auth.organizationId);
    if (!app || (slug !== undefined && slug !== app.slug)) throw new HttpError(404, HOST_APP_NOT_FOUND);
    return app;
  }
  // Sessione della piattaforma (senza organizzazione) o nessuna autenticazione: nessuna App
  if (!auth || auth.kind === "platform") throw new HttpError(404, HOST_APP_NOT_FOUND);
  const [app] = await db
    .select()
    .from(appsTable)
    .where(and(eq(appsTable.slug, slug ?? DEFAULT_HOST_APP_SLUG), eq(appsTable.organizationId, auth.organizationId)))
    .limit(1);
  if (!app) throw new HttpError(404, HOST_APP_NOT_FOUND);
  return app;
}
