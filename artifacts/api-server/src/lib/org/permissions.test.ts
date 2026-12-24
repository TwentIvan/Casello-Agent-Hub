import { describe, expect, it } from "vitest";
import { can } from "./permissions";
import { ORG_MESSAGES } from "./messages";
import type { OrgActor, OrgObject } from "./types";

const ORG = 1;
const admin: OrgActor = { userId: 10, organizationId: ORG, role: "admin", channel: "session" };
const member: OrgActor = { userId: 20, organizationId: ORG, role: "member", channel: "session" };
const other = 30; // un altro membro

const catalogTypes = ["app", "agent", "tool", "skill", "team_template"] as const;

describe("can: organizzazione diversa", () => {
  it("ogni oggetto di un'altra organizzazione è hidden, anche per l'admin", () => {
    const objs: OrgObject[] = [
      { type: "app", organizationId: 2 },
      { type: "trigger", organizationId: 2, createdBy: 10 },
      { type: "team", organizationId: 2, createdBy: 10, activatedBy: 10, status: "active" },
      { type: "run", organizationId: 2, startedByUserId: 10, triggerCreatedBy: null },
      { type: "pending_action", organizationId: 2, userId: 10 },
      { type: "bug_report", organizationId: 2, teamGuideId: 10 },
    ];
    for (const o of objs) {
      expect(can(admin, "view", o)).toBe("hidden");
      expect(can(member, "view", o)).toBe("hidden");
    }
  });
});

describe("can: cataloghi (app, agenti, tool, skill, modelli di squadra)", () => {
  for (const type of catalogTypes) {
    const obj: OrgObject = { type, organizationId: ORG };
    it(`${type}: l'admin vede, usa, modifica`, () => {
      expect(can(admin, "view", obj)).toBe("allow");
      expect(can(admin, "use", obj)).toBe("allow");
      expect(can(admin, "edit", obj)).toBe("allow");
    });
    it(`${type}: il membro vede e usa, non modifica`, () => {
      expect(can(member, "view", obj)).toBe("allow");
      expect(can(member, "use", obj)).toBe("allow");
      expect(can(member, "edit", obj)).toBe("forbidden");
    });
  }
  it("azioni non elencate (decide, guide, manage_members) sono forbidden", () => {
    const obj: OrgObject = { type: "agent", organizationId: ORG };
    expect(can(admin, "decide", obj)).toBe("forbidden");
    expect(can(admin, "guide", obj)).toBe("forbidden");
    expect(can(admin, "manage_members", obj)).toBe("forbidden");
  });
});

describe("can: segreti, indirizzi, autenticazione", () => {
  const app: OrgObject = { type: "app", organizationId: ORG };
  it("admin da sessione: allow", () => {
    expect(can(admin, "edit_secrets", app)).toBe("allow");
  });
  it("admin da token, embed o run: forbidden", () => {
    for (const channel of ["token", "embed", "run"] as const) {
      expect(can({ ...admin, channel }, "edit_secrets", app)).toBe("forbidden");
    }
  });
  it("membro: forbidden anche da sessione", () => {
    expect(can(member, "edit_secrets", app)).toBe("forbidden");
  });
});

describe("can: squadra in bozza", () => {
  const mine: OrgObject = { type: "team", organizationId: ORG, createdBy: 20, activatedBy: null, status: "draft" };
  const theirs: OrgObject = { type: "team", organizationId: ORG, createdBy: other, activatedBy: null, status: "draft" };
  it("il membro vede e modifica le sue", () => {
    expect(can(member, "view", mine)).toBe("allow");
    expect(can(member, "edit", mine)).toBe("allow");
  });
  it("il membro non vede la bozza di un altro", () => {
    expect(can(member, "view", theirs)).toBe("hidden");
    expect(can(member, "edit", theirs)).toBe("hidden");
  });
  it("l'admin vede e modifica ogni bozza", () => {
    expect(can(admin, "view", theirs)).toBe("allow");
    expect(can(admin, "edit", theirs)).toBe("allow");
  });
  it("attivarla (guide) è solo di chi l'ha creata, anche rispetto all'admin", () => {
    expect(can(member, "guide", mine)).toBe("allow");
    expect(can(admin, "guide", theirs)).toBe("forbidden");
    expect(can(admin, "guide", { ...theirs, createdBy: admin.userId } as OrgObject)).toBe("allow");
  });
});

describe("can: squadra attiva", () => {
  const mine: OrgObject = { type: "team", organizationId: ORG, createdBy: other, activatedBy: 20, status: "active" };
  const theirs: OrgObject = { type: "team", organizationId: ORG, createdBy: 20, activatedBy: other, status: "active" };
  it("chi l'ha attivata (o la riceve in cessione) la guida", () => {
    for (const a of ["view", "edit", "guide", "close"] as const) {
      expect(can(member, a, mine)).toBe("allow");
    }
  });
  it("il membro non vede la squadra attivata da un altro, anche se l'ha creata lui", () => {
    expect(can(member, "view", theirs)).toBe("hidden");
    expect(can(member, "guide", theirs)).toBe("hidden");
  });
  it("l'admin su una squadra altrui: vede e chiude, non guida né scrive dentro", () => {
    expect(can(admin, "view", theirs)).toBe("allow");
    expect(can(admin, "close", theirs)).toBe("allow");
    expect(can(admin, "guide", theirs)).toBe("forbidden");
    expect(can(admin, "edit", theirs)).toBe("forbidden");
  });
  it("l'admin che l'ha attivata la guida", () => {
    const own: OrgObject = { ...theirs, activatedBy: 10 } as OrgObject;
    expect(can(admin, "guide", own)).toBe("allow");
  });
  it("una squadra chiusa segue le regole delle attive", () => {
    const closed: OrgObject = { ...theirs, status: "closed" } as OrgObject;
    expect(can(member, "view", closed)).toBe("hidden");
    expect(can(admin, "view", closed)).toBe("allow");
  });
});

describe("can: run", () => {
  const byMe: OrgObject = { type: "run", organizationId: ORG, startedByUserId: 20, triggerCreatedBy: null };
  const byOther: OrgObject = { type: "run", organizationId: ORG, startedByUserId: other, triggerCreatedBy: null };
  const triggerMine: OrgObject = { type: "run", organizationId: ORG, startedByUserId: null, triggerCreatedBy: 20 };
  const triggerOther: OrgObject = { type: "run", organizationId: ORG, startedByUserId: null, triggerCreatedBy: other };
  it("run avviata a mano dal membro: vede, istruisce, annulla", () => {
    for (const a of ["view", "guide", "close"] as const) expect(can(member, a, byMe)).toBe("allow");
  });
  it("run avviata a mano da un altro: hidden per il membro", () => {
    expect(can(member, "view", byOther)).toBe("hidden");
  });
  it("admin su run altrui: vede e annulla, non istruisce", () => {
    expect(can(admin, "view", byOther)).toBe("allow");
    expect(can(admin, "close", byOther)).toBe("allow");
    expect(can(admin, "guide", byOther)).toBe("forbidden");
  });
  it("run di un innesco: il membro la vede solo se ha creato l'innesco", () => {
    expect(can(member, "view", triggerMine)).toBe("allow");
    expect(can(member, "view", triggerOther)).toBe("hidden");
    expect(can(admin, "view", triggerOther)).toBe("allow");
  });
});

describe("can: inneschi", () => {
  const mine: OrgObject = { type: "trigger", organizationId: ORG, createdBy: 20 };
  const theirs: OrgObject = { type: "trigger", organizationId: ORG, createdBy: other };
  it("il membro gestisce solo i suoi", () => {
    expect(can(member, "view", mine)).toBe("allow");
    expect(can(member, "edit", mine)).toBe("allow");
    expect(can(member, "view", theirs)).toBe("hidden");
    expect(can(member, "edit", theirs)).toBe("hidden");
  });
  it("l'admin gestisce tutti", () => {
    expect(can(admin, "view", theirs)).toBe("allow");
    expect(can(admin, "edit", theirs)).toBe("allow");
  });
  it("segreti del webhook: solo da sessione, del proprietario o dell'admin", () => {
    expect(can(member, "edit_secrets", mine)).toBe("allow");
    expect(can({ ...member, channel: "token" }, "edit_secrets", mine)).toBe("forbidden");
    expect(can(admin, "edit_secrets", theirs)).toBe("allow");
  });
});

describe("can: voci «Da confermare»", () => {
  const mine: OrgObject = { type: "pending_action", organizationId: ORG, userId: 20 };
  const theirs: OrgObject = { type: "pending_action", organizationId: ORG, userId: other };
  it("il membro vede e decide le sue", () => {
    expect(can(member, "view", mine)).toBe("allow");
    expect(can(member, "decide", mine)).toBe("allow");
  });
  it("il membro non vede quelle di un altro", () => {
    expect(can(member, "view", theirs)).toBe("hidden");
    expect(can(member, "decide", theirs)).toBe("hidden");
  });
  it("l'admin vede quelle altrui ma non le decide", () => {
    expect(can(admin, "view", theirs)).toBe("allow");
    expect(can(admin, "decide", theirs)).toBe("forbidden");
  });
  it("l'admin decide le sue", () => {
    expect(can(admin, "decide", { ...mine, userId: 10 })).toBe("allow");
  });
});

describe("can: segnalazioni dei bug", () => {
  const guidedByMe: OrgObject = { type: "bug_report", organizationId: ORG, teamGuideId: 20 };
  const guidedByOther: OrgObject = { type: "bug_report", organizationId: ORG, teamGuideId: other };
  const noTeam: OrgObject = { type: "bug_report", organizationId: ORG, teamGuideId: null };
  it("l'admin vede tutto", () => {
    expect(can(admin, "view", guidedByOther)).toBe("allow");
    expect(can(admin, "view", noTeam)).toBe("allow");
  });
  it("il membro le vede solo se guida la squadra designata", () => {
    expect(can(member, "view", guidedByMe)).toBe("allow");
    expect(can(member, "view", guidedByOther)).toBe("hidden");
    expect(can(member, "view", noTeam)).toBe("hidden");
  });
  it("il membro guida della squadra non le chiude né modifica", () => {
    expect(can(member, "close", guidedByMe)).toBe("forbidden");
  });
});

describe("ORG_MESSAGES", () => {
  it("ha i messaggi fissi attesi, senza punti esclamativi", () => {
    expect(ORG_MESSAGES.teamGuide("Anna")).toContain("Anna");
    for (const k of ["catalogAdminOnly", "secretsConsoleOnly", "notMember", "lastAdmin", "lastPlatformAdmin", "decideOwnOnly"] as const) {
      expect(ORG_MESSAGES[k]).toBeTruthy();
      expect(ORG_MESSAGES[k]).not.toContain("!");
    }
  });
});

describe("can: organizzazione, cessione, run su agente", () => {
  const org: OrgObject = { type: "organization", organizationId: ORG };
  it("organizzazione: tutti vedono, solo l'admin gestisce i membri", () => {
    expect(can(admin, "view", org)).toBe("allow");
    expect(can(member, "view", org)).toBe("allow");
    expect(can(admin, "manage_members", org)).toBe("allow");
    expect(can(member, "manage_members", org)).toBe("forbidden");
    expect(can(admin, "view", { type: "organization", organizationId: 2 })).toBe("hidden");
  });
  it("cessione di squadra attiva: chi guida e admin; altri hidden", () => {
    const t = (activatedBy: number): OrgObject => ({ type: "team", organizationId: ORG, createdBy: null, activatedBy, status: "active" });
    expect(can(member, "transfer", t(20))).toBe("allow");
    expect(can(admin, "transfer", t(other))).toBe("allow");
    expect(can(member, "transfer", t(other))).toBe("hidden");
  });
  it("cessione in attesa: il destinatario vede la squadra e accetta, non la guida; gli altri no", () => {
    const offered = (to: number, status = "active"): OrgObject => ({ type: "team", organizationId: ORG, createdBy: null, activatedBy: other, status, transferToUserId: to });
    expect(can(member, "view", offered(20))).toBe("allow");
    expect(can(member, "accept_transfer", offered(20))).toBe("allow");
    expect(can(member, "edit", offered(20))).toBe("forbidden");
    expect(can(member, "guide", offered(20))).toBe("forbidden");
    expect(can(admin, "accept_transfer", offered(20))).toBe("forbidden");
    expect(can(admin, "accept_transfer", offered(admin.userId))).toBe("allow");
    expect(can(member, "accept_transfer", offered(other))).toBe("hidden");
    // Cessione rimasta su una squadra chiusa: non vale più
    expect(can(member, "view", offered(20, "closed"))).toBe("hidden");
  });
  it("run: admin e membri avviano un agente; non altri tipi", () => {
    const agent: OrgObject = { type: "agent", organizationId: ORG };
    expect(can(admin, "run", agent)).toBe("allow");
    expect(can(member, "run", agent)).toBe("allow");
    expect(can(member, "run", { type: "app", organizationId: ORG })).toBe("forbidden");
    expect(can(member, "run", { type: "agent", organizationId: 2 })).toBe("hidden");
  });
});

describe("can: conversazioni dei personaggi", () => {
  const conv = (userId: number, organizationId = ORG): OrgObject => ({ type: "character_conversation", organizationId, userId });
  it("solo il proprietario la vede e la usa; l'admin non legge quelle altrui", () => {
    for (const action of ["view", "use", "edit", "close", "decide"] as const) expect(can(member, action, conv(member.userId))).toBe("allow");
    expect(can(member, "manage_members", conv(member.userId))).toBe("forbidden");
    expect(can(admin, "view", conv(member.userId))).toBe("hidden");
    expect(can(member, "view", conv(other))).toBe("hidden");
  });
  it("di un'altra organizzazione: hidden anche per il proprietario", () => {
    expect(can(member, "view", conv(member.userId, 2))).toBe("hidden");
  });
});
