import { Redirect } from "wouter";
import { AGENTS_HEALTH_HREF } from "@/lib/agents-tabs";

/**
 * La «Flotta» è diventata la scheda «Salute» della pagina Agenti (`components/fleet/fleet-view.tsx`): i link e i
 * segnalibri a /fleet arrivano lì, senza lasciare /fleet nella cronologia.
 */
export default function FleetPage() {
  return <Redirect to={AGENTS_HEALTH_HREF} replace />;
}
