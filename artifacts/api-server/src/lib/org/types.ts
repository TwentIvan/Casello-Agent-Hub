// Tipi dei permessi per organizzazione (spec 2026-12-21-botcave-organizzazioni-design.md, §6).
export type OrgRole = "admin" | "member";

export interface OrgActor {
  userId: number;
  organizationId: number;
  role: OrgRole;
  channel: "session" | "token" | "embed" | "run";
}

export type OrgAction =
  | "view"
  | "use"
  | "edit"
  | "edit_secrets"
  | "run"
  | "guide"
  | "close"
  | "decide"
  | "manage_members"
  | "transfer"
  /** Accettare la cessione di una squadra: solo il destinatario. */
  | "accept_transfer";

export type OrgObject =
  | {
      type: "app" | "agent" | "tool" | "skill" | "team_template" | "trigger";
      organizationId: number;
      createdBy?: number | null;
    }
  | {
      type: "team";
      organizationId: number;
      createdBy: number | null;
      activatedBy: number | null;
      status: string;
      /** Destinatario di una cessione in attesa (null o assente = nessuna). */
      transferToUserId?: number | null;
    }
  | {
      type: "run";
      organizationId: number;
      startedByUserId: number | null;
      triggerCreatedBy: number | null;
    }
  | { type: "organization"; organizationId: number }
  | { type: "pending_action"; organizationId: number; userId: number }
  | { type: "bug_report"; organizationId: number; teamGuideId: number | null }
  /**
   * Conversazione di Alfred o Lucius: personale (`userId`) dentro un'organizzazione. Il filo di Alfred segue l'utente: si
   * carica con l'organizzazione dell'attore (lib/org/load.ts).
   */
  | { type: "character_conversation"; organizationId: number; userId: number };

export type OrgDecision = "allow" | "hidden" | "forbidden";
