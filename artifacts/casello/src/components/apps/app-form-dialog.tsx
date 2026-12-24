import { useState, type ReactNode } from "react";
import { useFieldArray, useForm, type UseFormReturn } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { useQueryClient } from "@tanstack/react-query";
import {
  type App,
  getGetDashboardStatsQueryKey,
  getGetDefaultModelQueryKey,
  getListAppsQueryKey,
  useCreateApp,
  useGetDefaultModel,
  useUpdateApp,
} from "@workspace/api-client-react";
import { ModelPicker } from "@/components/ai/model-picker";
import { AppBootstrapForm } from "@/components/apps/app-bootstrap-form";
import { AppFromGithubForm } from "@/components/apps/app-from-github-form";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Form, FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { apiErrorMessage } from "@/lib/api-errors";
import { SECRET_RESET_MESSAGES, secretResetWarning } from "@/lib/app-secret-reset";

const appFormSchema = z.object({
  name: z.string().trim().min(1, "Il nome è obbligatorio."),
  description: z.string().trim(),
  baseUrl: z.string().trim().url("Inserisci un URL completo, es. https://mister.example.com."),
  status: z.enum(["active", "inactive"]),
  internalBaseUrl: z.string().trim().refine((v) => v === "" || URL.canParse(v), "Inserisci un URL completo, es. http://mister:3000."),
  mcpUrl: z.string().trim().refine((v) => v === "" || URL.canParse(v), "Inserisci un URL completo, es. https://mister.example.com/mcp."),
  userAuthEnabled: z.boolean(),
  userAuthHeader: z.string().trim(),
  userAuthScheme: z.string().trim(),
  serviceAuthEnabled: z.boolean(),
  serviceAuthHeader: z.string().trim(),
  serviceAuthScheme: z.string().trim(),
  serviceSecret: z.string(),
  extraHeaders: z.array(z.object({ name: z.string().trim(), value: z.string().trim() })),
}).superRefine((v, ctx) => {
  // Una riga del tutto vuota si scarta al salvataggio; una riga a metà no
  v.extraHeaders.forEach((h, i) => {
    if (!h.name && h.value) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["extraHeaders", i, "name"], message: "Il nome è obbligatorio." });
    }
    if (h.name && !h.value) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["extraHeaders", i, "value"], message: "Il valore è obbligatorio." });
    }
  });
  if (v.userAuthEnabled && !v.userAuthHeader) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["userAuthHeader"], message: "L'header è obbligatorio." });
  }
  if (v.serviceAuthEnabled && !v.serviceAuthHeader) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["serviceAuthHeader"], message: "L'header è obbligatorio." });
  }
});

type AppFormValues = z.infer<typeof appFormSchema>;

function AuthFields({
  form,
  prefix,
  title,
  hint,
  onDisable,
  children,
}: {
  form: UseFormReturn<AppFormValues>;
  prefix: "user" | "service";
  title: string;
  hint: string;
  onDisable?: () => void;
  children?: ReactNode;
}) {
  const enabled = form.watch(`${prefix}AuthEnabled`);
  return (
    <div className="space-y-3 rounded-md border p-3">
      <FormField
        control={form.control}
        name={`${prefix}AuthEnabled`}
        render={({ field }) => (
          <FormItem className="flex items-center justify-between gap-3 space-y-0">
            <div>
              <FormLabel>{title}</FormLabel>
              <p className="text-xs text-muted-foreground">{hint}</p>
            </div>
            <FormControl>
              <Switch
                checked={field.value}
                onCheckedChange={(checked) => {
                  field.onChange(checked);
                  if (!checked) onDisable?.();
                }}
                aria-label={title}
              />
            </FormControl>
          </FormItem>
        )}
      />
      {enabled && (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            <FormField
              control={form.control}
              name={`${prefix}AuthHeader`}
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Header</FormLabel>
                  <FormControl>
                    <Input className="font-mono" {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name={`${prefix}AuthScheme`}
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Schema</FormLabel>
                  <FormControl>
                    <Input className="font-mono" placeholder="Vuoto = valore grezzo" {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
          </div>
          {children}
        </>
      )}
    </div>
  );
}

/** Header fissi dell'app: righe nome/valore, mandati su ogni chiamata ai tool. */
function ExtraHeadersFields({ form }: { form: UseFormReturn<AppFormValues> }) {
  const { fields, append, remove } = useFieldArray({ control: form.control, name: "extraHeaders" });
  return (
    <div className="space-y-3 rounded-md border p-3">
      <div>
        <p className="text-sm font-medium">Header fissi</p>
        <p className="text-xs text-muted-foreground">
          Mandati su ogni chiamata ai tool dell'app (es. X-Organization-Id). Non sono segreti: per le credenziali usa
          l'autenticazione di servizio.
        </p>
      </div>
      {fields.map((row, index) => (
        <div key={row.id} className="flex items-start gap-2">
          <FormField
            control={form.control}
            name={`extraHeaders.${index}.name`}
            render={({ field }) => (
              <FormItem className="min-w-0 flex-1">
                <FormControl>
                  <Input className="font-mono" placeholder="Nome" aria-label={`Nome dell'header ${index + 1}`} {...field} />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
          <FormField
            control={form.control}
            name={`extraHeaders.${index}.value`}
            render={({ field }) => (
              <FormItem className="min-w-0 flex-1">
                <FormControl>
                  <Input className="font-mono" placeholder="Valore" aria-label={`Valore dell'header ${index + 1}`} {...field} />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
          <Button type="button" variant="ghost" size="sm" onClick={() => remove(index)}>
            Togli
          </Button>
        </div>
      ))}
      {fields.length < 10 && (
        <Button type="button" variant="outline" size="sm" onClick={() => append({ name: "", value: "" })}>
          Aggiungi header
        </Button>
      )}
    </div>
  );
}

interface AppFormDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** App da modificare; assente per crearne una nuova. */
  app?: App;
}

export function AppFormDialog({ open, onOpenChange, app }: AppFormDialogProps) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  // Il segreto non torna mai dall'API: resta invariato salvo nuovo valore o rimozione esplicita.
  const [clearSecret, setClearSecret] = useState(false);
  // Solo in creazione: collegare un'App esistente (a mano o da un repository GitHub) o farne nascere una da zero
  const [mode, setMode] = useState<"github" | "existing" | "scratch">("github");
  const secretSet = app?.serviceSecretSet === true && !clearSecret;
  // Solo in creazione: modello dell'agente generale, precompilato col predefinito dell'utente.
  const defaultModel = useGetDefaultModel({ query: { queryKey: getGetDefaultModelQueryKey(), enabled: !app } });
  const [generalModel, setGeneralModel] = useState<number | null | undefined>(undefined);
  const generalAgentAiModelId = generalModel !== undefined ? generalModel : (defaultModel.data?.aiModelId ?? null);
  const form = useForm<AppFormValues>({
    resolver: zodResolver(appFormSchema),
    defaultValues: {
      name: app?.name ?? "",
      description: app?.description ?? "",
      baseUrl: app?.baseUrl ?? "",
      status: app?.status ?? "active",
      internalBaseUrl: app?.internalBaseUrl ?? "",
      mcpUrl: app?.mcpUrl ?? "",
      userAuthEnabled: app ? Boolean(app.userAuth) : true,
      userAuthHeader: app?.userAuth?.header ?? "Authorization",
      userAuthScheme: app ? (app.userAuth?.scheme ?? "") : "Bearer",
      serviceAuthEnabled: Boolean(app?.serviceAuth),
      serviceAuthHeader: app?.serviceAuth?.header ?? "Authorization",
      serviceAuthScheme: app ? (app.serviceAuth?.scheme ?? "") : "Bearer",
      serviceSecret: "",
      extraHeaders: (app?.extraHeaders ?? []).map((h) => ({ name: h.name, value: h.value })),
    },
  });

  const onSuccess = (saved: App) => {
    void queryClient.invalidateQueries({ queryKey: getListAppsQueryKey() });
    void queryClient.invalidateQueries({ queryKey: getGetDashboardStatsQueryKey() });
    toast({ title: app ? "App aggiornata" : "App creata", description: saved.name });
    onOpenChange(false);
  };
  const onError = (error: unknown) =>
    toast({ variant: "destructive", title: "Salvataggio non riuscito", description: apiErrorMessage(error) });

  // Cambiando l'origine di un indirizzo o l'header di servizio senza un segreto nuovo il server cancella quello salvato:
  // si avvisa prima di salvare (solo in modifica, con l'autenticazione di servizio accesa e senza «Rimuovi» già scelto)
  const watched = form.watch();
  const serviceResetWarning =
    app && watched.serviceAuthEnabled && !clearSecret
      ? secretResetWarning(
          {
            baseUrl: watched.baseUrl,
            internalBaseUrl: watched.internalBaseUrl,
            mcpUrl: watched.mcpUrl,
            serviceAuth: { header: watched.serviceAuthHeader, scheme: watched.serviceAuthScheme || null },
            serviceSecret: watched.serviceSecret,
          },
          app,
        )
      : null;

  const createApp = useCreateApp({ mutation: { onSuccess, onError } });
  const updateApp = useUpdateApp({ mutation: { onSuccess, onError } });
  const saving = createApp.isPending || updateApp.isPending;

  const onSubmit = (values: AppFormValues) => {
    const { userAuthEnabled, userAuthHeader, userAuthScheme, serviceAuthEnabled, serviceAuthHeader, serviceAuthScheme, serviceSecret, extraHeaders, ...rest } = values;
    const common = {
      name: rest.name,
      baseUrl: rest.baseUrl,
      status: rest.status,
      internalBaseUrl: rest.internalBaseUrl || null,
      mcpUrl: rest.mcpUrl || null,
      userAuth: userAuthEnabled ? { header: userAuthHeader, scheme: userAuthScheme || null } : null,
      serviceAuth: serviceAuthEnabled ? { header: serviceAuthHeader, scheme: serviceAuthScheme || null } : null,
      extraHeaders: extraHeaders.filter((h) => h.name || h.value),
    };
    if (app) {
      // Segreto: inviato solo se digitato o rimosso; altrimenti resta quello salvato.
      // Con l'auth di servizio spenta il segreto salvato va cancellato; un valore digitato non si invia mai.
      const secret = !serviceAuthEnabled
        ? app.serviceSecretSet
          ? { serviceSecret: null }
          : {}
        : serviceSecret
          ? { serviceSecret }
          : clearSecret
            ? { serviceSecret: null }
            : {};
      updateApp.mutate({ id: app.id, data: { ...common, description: rest.description || null, ...secret } });
    } else {
      createApp.mutate({
        data: {
          ...common,
          description: rest.description || undefined,
          ...(serviceAuthEnabled && serviceSecret ? { serviceSecret } : {}),
          ...(generalAgentAiModelId !== null ? { generalAgentAiModelId } : {}),
        },
      });
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{app ? "Modifica app" : "Nuova app"}</DialogTitle>
          <DialogDescription>
            {!app && mode === "scratch"
              ? "Botcave crea l'app da un repository modello, la registra e la fa analizzare."
              : !app && mode === "github"
                ? "Scegli il repository: Botcave registra l'app con il suo codice e la fa analizzare."
                : "L'applicazione che i suoi agenti potranno chiamare tramite i propri strumenti."}
          </DialogDescription>
        </DialogHeader>
        {!app && (
          <div className="flex flex-wrap gap-2" role="group" aria-label="Tipo di nuova app">
            <Button type="button" size="sm" variant={mode === "github" ? "default" : "outline"} aria-pressed={mode === "github"} onClick={() => setMode("github")}>
              Da GitHub
            </Button>
            <Button type="button" size="sm" variant={mode === "existing" ? "default" : "outline"} aria-pressed={mode === "existing"} onClick={() => setMode("existing")}>
              A mano
            </Button>
            <Button type="button" size="sm" variant={mode === "scratch" ? "default" : "outline"} aria-pressed={mode === "scratch"} onClick={() => setMode("scratch")}>
              Da zero
            </Button>
          </div>
        )}
        {!app && mode === "scratch" ? (
          <AppBootstrapForm onDone={() => onOpenChange(false)} onCancel={() => onOpenChange(false)} />
        ) : !app && mode === "github" ? (
          <AppFromGithubForm onDone={() => onOpenChange(false)} onCancel={() => onOpenChange(false)} />
        ) : (
        <Form {...form}>
          <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
            <FormField
              control={form.control}
              name="name"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Nome</FormLabel>
                  <FormControl>
                    <Input placeholder="es. Mister" autoFocus {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="description"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Descrizione</FormLabel>
                  <FormControl>
                    <Textarea rows={3} placeholder="Facoltativa" {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="baseUrl"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Base URL</FormLabel>
                  <FormControl>
                    <Input placeholder="es. https://mister.example.com" inputMode="url" {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="status"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Stato</FormLabel>
                  <Select value={field.value} onValueChange={field.onChange}>
                    <FormControl>
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                    </FormControl>
                    <SelectContent>
                      <SelectItem value="active">Attiva</SelectItem>
                      <SelectItem value="inactive">Inattiva</SelectItem>
                    </SelectContent>
                  </Select>
                  <FormMessage />
                </FormItem>
              )}
            />
            {!app && (
              <div className="space-y-2">
                <Label htmlFor="general-agent-model">Modello dell'agente generale</Label>
                <ModelPicker id="general-agent-model" value={generalAgentAiModelId} onChange={setGeneralModel} />
                <p className="text-xs text-muted-foreground">
                  Botcave crea con l'app il suo agente generale; senza modello le sue run non partono.
                </p>
              </div>
            )}
            <div className="space-y-4 border-t pt-4">
              <div>
                <h3 className="text-sm font-medium">Collegamento</h3>
                <p className="text-xs text-muted-foreground">Come gli agenti raggiungono l'app e si autenticano.</p>
              </div>
              <FormField
                control={form.control}
                name="internalBaseUrl"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Indirizzo interno</FormLabel>
                    <FormControl>
                      <Input placeholder="Facoltativo, es. http://mister:3000/api" inputMode="url" {...field} />
                    </FormControl>
                    <FormDescription>Se presente, le chiamate dei tool partono da qui invece che dalla base URL.</FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="mcpUrl"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Server MCP</FormLabel>
                    <FormControl>
                      <Input placeholder="Facoltativo, es. https://mister.example.com/mcp" inputMode="url" {...field} />
                    </FormControl>
                    <FormDescription>
                      Se presente, «Aggiorna strumenti» nel catalogo legge da qui gli strumenti dell'app.
                    </FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <AuthFields form={form} prefix="user" title="Autenticazione utente" hint="Il token dell'utente viene inoltrato all'app." />
              <AuthFields
                form={form}
                prefix="service"
                onDisable={() => {
                  form.setValue("serviceSecret", "");
                  setClearSecret(false);
                }} title="Autenticazione di servizio" hint="Credenziale propria di Botcave, per i tool con identità di servizio.">
                {serviceResetWarning && (
                  <p role="status" className="text-xs text-accent-text">
                    {SECRET_RESET_MESSAGES.service}
                  </p>
                )}
                <FormField
                  control={form.control}
                  name="serviceSecret"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Segreto</FormLabel>
                      <div className="flex items-center gap-2">
                        <FormControl>
                          <Input
                            type="password"
                            autoComplete="new-password"
                            placeholder={secretSet ? "Impostato (lascia vuoto per non cambiarlo)" : "Non impostato"}
                            {...field}
                          />
                        </FormControl>
                        {secretSet && (
                          <Button type="button" variant="outline" size="sm" onClick={() => setClearSecret(true)}>
                            Rimuovi
                          </Button>
                        )}
                      </div>
                      {clearSecret && app?.serviceSecretSet && !field.value && (
                        <FormDescription>
                          Il segreto verrà cancellato al salvataggio.{" "}
                          <button type="button" className="underline" onClick={() => setClearSecret(false)}>
                            Annulla rimozione
                          </button>
                        </FormDescription>
                      )}
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </AuthFields>
              <ExtraHeadersFields form={form} />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                Annulla
              </Button>
              <Button type="submit" disabled={saving}>
                {saving ? "Salvataggio…" : app ? "Salva" : "Crea app"}
              </Button>
            </DialogFooter>
          </form>
        </Form>
        )}
      </DialogContent>
    </Dialog>
  );
}
