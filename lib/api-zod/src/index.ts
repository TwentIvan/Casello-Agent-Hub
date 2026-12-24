export * from "./generated/api";
export * from "./generated/types";
// Orval genera sia lo schema zod dei parametri di path sia il tipo dei parametri di query con lo stesso
// nome: vince lo schema zod (i tipi dei parametri di query vengono dal client React)
export {
  StartZipAnalysisParams,
  ExportAnalysisIssuesParams,
  UpdateMemoryNoteParams,
  DeleteMemoryNoteParams,
  DeleteMemoryHistoryEntryParams,
  GetAlfredNotificationsParams,
  GetAppEvolutionConsentTextParams,
  GetEmbedBugParams,
  AddEmbedBugMessageParams,
  ListAppBugsParams,
  GetLeadConversationParams,
  DeleteLeadConversationParams,
  SendLeadMessageParams,
  GetPendingActionParams,
  ApprovePendingActionParams,
  RejectPendingActionParams,
} from "./generated/api";
