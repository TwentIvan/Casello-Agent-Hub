import type { OrgAction, OrgActor, OrgDecision, OrgObject } from "./types";

// Funzione pura: nessun DB, nessuna rete. Tabella esplicita (spec §6.2):
// un'azione non elencata per un tipo, su un oggetto visibile, vale "forbidden".

type Allowed = readonly OrgAction[];

const allow = (list: Allowed, action: OrgAction): OrgDecision =>
  list.includes(action) ? "allow" : "forbidden";

export function can(actor: OrgActor, action: OrgAction, object: OrgObject): OrgDecision {
  // Un oggetto di un'altra organizzazione non esiste per nessuno.
  if (object.organizationId !== actor.organizationId) return "hidden";
  const admin = actor.role === "admin";
  const me = actor.userId;
  // I segreti si toccano solo da sessione (console).
  const secretsOk = actor.channel === "session";

  switch (object.type) {
    case "app":
    case "agent":
    case "tool":
    case "skill":
    case "team_template": {
      if (action === "edit_secrets") return admin && secretsOk ? "allow" : "forbidden";
      // Avviare una run è uso del catalogo: solo sugli agenti.
      if (action === "run" && object.type === "agent") return "allow";
      if (admin) return allow(["view", "use", "edit"], action);
      return allow(["view", "use"], action);
    }

    case "organization": {
      // Membri, inviti e tetto dell'organizzazione: solo admin.
      if (action === "manage_members") return admin ? "allow" : "forbidden";
      return allow(["view"], action);
    }

    case "trigger": {
      const own = object.createdBy != null && object.createdBy === me;
      if (!admin && !own) return "hidden";
      if (action === "edit_secrets") return secretsOk ? "allow" : "forbidden";
      return allow(["view", "use", "edit"], action);
    }

    case "team": {
      const draft = object.status === "draft";
      if (draft) {
        const own = object.createdBy != null && object.createdBy === me;
        if (!admin && !own) return "hidden";
        return allow(["view", "edit"], action);
      }
      const guide = object.activatedBy != null && object.activatedBy === me;
      if (guide) return allow(["view", "edit", "guide", "close", "transfer"], action);
      if (admin) return allow(["view", "close", "transfer"], action);
      return "hidden";
    }

    case "run": {
      const own =
        (object.startedByUserId != null && object.startedByUserId === me) ||
        (object.startedByUserId == null &&
          object.triggerCreatedBy != null &&
          object.triggerCreatedBy === me);
      if (own) return allow(["view", "guide", "close"], action);
      // L'admin annulla (close) qualunque run dell'organizzazione, di innesco comprese.
      if (admin) return allow(["view", "close"], action);
      return "hidden";
    }

    case "pending_action": {
      const own = object.userId === me;
      if (own) return allow(["view", "decide"], action);
      if (admin) return allow(["view"], action);
      return "hidden";
    }

    case "bug_report": {
      if (admin) return allow(["view", "edit", "close"], action);
      if (object.teamGuideId != null && object.teamGuideId === me) return allow(["view"], action);
      return "hidden";
    }
  }
}
