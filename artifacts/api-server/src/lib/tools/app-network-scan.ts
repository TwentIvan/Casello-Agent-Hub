import { asc } from "drizzle-orm";
import { appsTable, db } from "@workspace/db";
import { APP_NETWORK_MESSAGES, checkAppAddress, checkAppOpenapiAddress } from "./app-network";

/**
 * Id delle App con almeno un indirizzo (`base_url`, `internal_base_url`, `mcp_url`, `openapi_url`) che il filtro di rete
 * non ammette. Serve all'avviso dell'avvio dopo l'introduzione del filtro: le chiamate a quelle App falliscono finché
 * l'indirizzo non si corregge o l'host non entra in `APP_INTERNAL_HOSTS`. Solo letture, nessuna risoluzione DNS.
 */
export async function scanAppAddresses(): Promise<number[]> {
  const apps = await db
    .select({
      id: appsTable.id,
      baseUrl: appsTable.baseUrl,
      internalBaseUrl: appsTable.internalBaseUrl,
      mcpUrl: appsTable.mcpUrl,
      openapiUrl: appsTable.openapiUrl,
    })
    .from(appsTable)
    .orderBy(asc(appsTable.id));
  // Solo i rifiuti del filtro: un indirizzo malformato (salvato prima delle regole attuali) ha già i suoi errori
  const notAllowed = (result: string | null): boolean => result === APP_NETWORK_MESSAGES.notAllowed;
  const blocked: number[] = [];
  for (const app of apps) {
    const addresses = [app.baseUrl, app.internalBaseUrl, app.mcpUrl].filter((v): v is string => !!v);
    const bad =
      addresses.some((a) => notAllowed(checkAppAddress(a))) || (app.openapiUrl ? notAllowed(checkAppOpenapiAddress(app.openapiUrl)) : false);
    if (bad) blocked.push(app.id);
  }
  return blocked;
}
