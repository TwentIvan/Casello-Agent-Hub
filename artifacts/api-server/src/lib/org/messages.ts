// Messaggi fissi dei permessi per organizzazione.
export const ORG_MESSAGES = {
  teamGuide: (name: string) => `squadra di ${name}: solo chi la guida la modifica`,
  catalogAdminOnly: "solo l'admin modifica i cataloghi: usa Proponi una modifica",
  secretsConsoleOnly: "indirizzi, autenticazione e segreti si modificano solo dalla console da un admin",
  notMember: "non fai parte di questa organizzazione",
  lastAdmin: "l'organizzazione deve avere almeno un admin",
  lastPlatformAdmin: "la piattaforma deve avere almeno un amministratore",
  decideOwnOnly: "ogni voce la decide solo il suo destinatario",
  notEnabled: "account non abilitato: chiedi un invito",
  membersAdminOnly: "solo l'admin gestisce membri e inviti",
  invalidEmail: "email non valida",
  slugTaken: "slug già usato",
  invalidName: "nome dell'organizzazione non valido: da 1 a 80 caratteri",
  memberNotFound: "membro non trovato",
  inviteNotFound: "invito non trovato",
  platformAdminNotFound: "amministratore non trovato",
} as const;
