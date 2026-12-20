/**
 * Compiti con codice (dei nodi e cloud) finiti la cui PR non si è ancora riusciti ad aprire o ad adottare (id del compito → squadra). In memoria: dopo un
 * riavvio la sorveglianza li ritrova dal DB (`pull-recovery.ts`). Finché ce n'è uno il lavoro della squadra non si chiude.
 */
const missing = new Map<number, number>();

export const markMissingPull = (taskId: number, instanceId: number): void => void missing.set(taskId, instanceId);
export const clearMissingPull = (taskId: number): void => void missing.delete(taskId);
export const missingPullIds = (): number[] => [...missing.keys()];
export const hasMissingPull = (instanceId: number): boolean => [...missing.values()].includes(instanceId);
