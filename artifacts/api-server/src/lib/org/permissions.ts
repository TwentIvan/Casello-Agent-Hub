import type { OrgAction, OrgActor, OrgDecision, OrgObject } from "./types";

// Funzione pura: nessun DB, nessuna rete. Tabella esplicita (spec §6.2):
// un'azione non elencata per un tipo, su un oggetto visibile, vale "forbidden".

const CATALOG_TYPES = new Set(["app", "agent", "tool", "skill", "team_template"]);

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
      if (!CATALOG_TYPES.has(object.type)) return "forbidden";
      if (action === "edit_secrets") return admin && secretsOk ? "allow" : "forbidden";
      if (admin) return allow(["view", "use", "edit"], action);
      return allow(["view", "use"], action);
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
      if (guide) return allow(["view", "edit", "guide", "close"], action);
      if (admin) return allow(["view", "close"], action);
      return "hidden";
    }

    case "run": {
      const own =
        (object.startedByUserId != null && object.startedByUserId === me) ||
        (object.startedByUserId == null &&
          object.triggerCreatedBy != null &&
          object.triggerCreatedBy === me);
      if (own) return allow(["view", "guide", "close"], action);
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
