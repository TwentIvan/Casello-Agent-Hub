import { useMemo, useRef, useState, type MutableRefObject } from "react";
import { usePanelSubject } from "@/components/panel/panel-context";
import { Link, useLocation, useParams } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import {
  ApiError,
  type TeamTemplate,
  type TeamTemplateInput,
  type TeamRoleLink,
  getGetTeamTemplateQueryKey,
  getListTeamTemplatesQueryKey,
  useCreateTeamTemplate,
  useDeleteTeamTemplate,
  useGetTeamTemplate,
  useSaveTeamTemplate,
} from "@workspace/api-client-react";
import { LuciusButton } from "@/components/characters/lucius-button";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { NewTeamDialog } from "@/components/teams/new-team-dialog";
import { type RoleDraft, draftFromView, newRole, toTemplateRole, withKeys } from "@/components/teams/role-draft";
import { RolesEditor } from "@/components/teams/roles-editor";
import { RoleLinksEditor } from "@/components/teams/role-links-editor";
import { type LinkDraft, linksFromApi, linksToApi, pruneDraftLinks } from "@/lib/role-links";
import { useToast } from "@/hooks/use-toast";
import { apiErrorMessage } from "@/lib/api-errors";
import { usePageCrumbs } from "@/components/layout/page-crumbs";
import { SECTION_LABELS } from "@/lib/crumbs";
import { Led } from "@/components/brand/led";

function toInput(name: string, description: string, roles: RoleDraft[], links: LinkDraft[] | TeamRoleLink[], fromApi = false): TeamTemplateInput {
  const keyed = withKeys(roles);
  return {
    name: name.trim(),
    description,
    roles: keyed.map(toTemplateRole),
    links: fromApi ? (links as TeamRoleLink[]) : linksToApi(keyed, links as LinkDraft[]),
  };
}

/** Editor del modello: nuovo (senza `template`) o versione successiva di uno esistente. */
function TemplateEditor({ template, dirtyRef }: { template?: TeamTemplate; dirtyRef?: MutableRefObject<boolean> }) {
  const [, navigate] = useLocation();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [name, setName] = useState(template?.name ?? "");
  const [description, setDescription] = useState(template?.description ?? "");
  const [initial] = useState(() => {
    const drafts = template ? template.roles.map(draftFromView) : [newRole([])];
    return { drafts, links: template ? linksFromApi(drafts, template.links) : [] };
  });
  const [roles, setRoles] = useState<RoleDraft[]>(initial.drafts);
  const [links, setLinks] = useState<LinkDraft[]>(initial.links);
  const [deleting, setDeleting] = useState(false);
  const [creatingTeam, setCreatingTeam] = useState(false);
  const readOnly = template?.archived ?? false;

  const savedInput = useMemo(
    () => (template ? JSON.stringify(toInput(template.name, template.description, template.roles.map(draftFromView), template.links, true)) : null),
    [template],
  );
  const dirty = savedInput !== JSON.stringify(toInput(name, description, roles, links));
  if (dirtyRef) dirtyRef.current = dirty;

  const onSaved = (saved: TeamTemplate, created: boolean) => {
    queryClient.setQueryData(getGetTeamTemplateQueryKey(saved.id), saved);
    void queryClient.invalidateQueries({ queryKey: getListTeamTemplatesQueryKey() });
    toast({ title: created ? "Modello creato" : `Versione ${saved.version} salvata` });
    if (created) navigate(`/team-templates/${saved.id}`);
  };
  const onError = (error: unknown) =>
    toast({ variant: "destructive", title: "Salvataggio non riuscito", description: apiErrorMessage(error) });
  const create = useCreateTeamTemplate({ mutation: { onSuccess: (t) => onSaved(t, true), onError } });
  const save = useSaveTeamTemplate({ mutation: { onSuccess: (t) => onSaved(t, false), onError } });
  const pending = create.isPending || save.isPending;

  const remove = useDeleteTeamTemplate({
    mutation: {
      onSuccess: (result) => {
        void queryClient.invalidateQueries({ queryKey: getListTeamTemplatesQueryKey() });
        setDeleting(false);
        if (result.deleted) {
          toast({ title: "Modello eliminato" });
          navigate("/team-templates");
        } else {
          void queryClient.invalidateQueries({ queryKey: getGetTeamTemplateQueryKey(template!.id) });
          toast({ title: "Modello archiviato", description: "Ha delle squadre, che ne ricordano l'origine: resta tra gli archiviati." });
        }
      },
      onError: (error) =>
        toast({ variant: "destructive", title: "Eliminazione non riuscita", description: apiErrorMessage(error) }),
    },
  });

  const submit = () => {
    const data = toInput(name, description, roles, links);
    if (template) save.mutate({ id: template.id, data });
    else create.mutate({ data });
  };

  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="break-words text-h2">{template?.name ?? "Nuovo modello di squadra"}</h2>
          {template && (
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <Badge variant="outline">Versione {template.version}</Badge>
              <Badge variant="outline">
                {template.instanceCount === 1 ? "1 squadra" : `${template.instanceCount} squadre`}
              </Badge>
              {template.archived && <Led state="idle" label="Archiviato" />}
            </div>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          {template && (
            <LuciusButton />
          )}
          {!readOnly && (
            <Button onClick={submit} disabled={pending || (template !== undefined && !dirty) || name.trim() === ""}>
              {pending ? "Salvataggio…" : template ? "Salva (nuova versione)" : "Crea modello"}
            </Button>
          )}
          {template && !template.archived && (
            <Button variant="outline" onClick={() => setCreatingTeam(true)} disabled={dirty}>
              Nuova squadra da questo modello
            </Button>
          )}
          {template && !template.archived && (
            <Button variant="outline" onClick={() => setDeleting(true)}>
              Elimina
            </Button>
          )}
        </div>
      </div>
      {template && dirty && !readOnly && (
        <p className="text-sm text-muted-foreground">Modifiche non salvate: il salvataggio crea la versione {template.version + 1}.</p>
      )}
      {readOnly && (
        <p className="text-sm text-muted-foreground">
          Modello archiviato: resta in sola lettura perché le sue squadre ne ricordano l'origine.
        </p>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Modello</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="template-name">Nome</Label>
            <Input id="template-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} disabled={readOnly} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="template-description">Descrizione</Label>
            <Textarea
              id="template-description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              rows={2}
              maxLength={2000}
              disabled={readOnly}
            />
          </div>
        </CardContent>
      </Card>

      {/* Ruoli e relazioni in due schede: il canvas ha tutto lo spazio senza allungare la pagina */}
      <Tabs defaultValue="roles" className="space-y-3">
        <TabsList>
          <TabsTrigger value="roles">Ruoli</TabsTrigger>
          <TabsTrigger value="links">Relazioni{links.length > 0 ? ` (${links.length})` : ""}</TabsTrigger>
        </TabsList>
        <TabsContent value="roles" className="mt-0">
          <RolesEditor roles={roles} onChange={setRoles} mode="template" readOnly={readOnly} />
        </TabsContent>
        <TabsContent value="links" className="mt-0">
          <RoleLinksEditor roles={roles} links={pruneDraftLinks(roles, links)} onChange={setLinks} readOnly={readOnly} />
        </TabsContent>
      </Tabs>

      {template && (
        <>
          <ConfirmDialog
            open={deleting}
            onOpenChange={setDeleting}
            title="Eliminare il modello?"
            description={
              template.instanceCount > 0
                ? "Ha delle squadre: invece di eliminarlo lo si archivia, così le squadre ne ricordano l'origine."
                : "Il modello e tutte le sue versioni vengono eliminati."
            }
            confirmLabel={template.instanceCount > 0 ? "Archivia" : "Elimina"}
            pending={remove.isPending}
            onConfirm={() => remove.mutate({ id: template.id })}
          />
          {creatingTeam && (
            <NewTeamDialog open onOpenChange={setCreatingTeam} template={{ id: template.id, name: template.name }} />
          )}
        </>
      )}
    </>
  );
}

export default function TeamTemplateDetailPage() {
  const params = useParams<{ id: string }>();
  const isNew = params.id === "new";
  const id = Number(params.id);
  const template = useGetTeamTemplate(id, {
    query: { queryKey: getGetTeamTemplateQueryKey(id), enabled: !isNew && Number.isInteger(id) },
  });
  const t = template.data;
  const dirtyRef = useRef(false);
  usePanelSubject({
    lucius: t
      ? { kind: "character", subjectType: "team_template", subjectId: String(t.id), title: `Modello di squadra · ${t.name}` }
      : null,
    hasUnsavedChanges: () => dirtyRef.current,
  });
  usePageCrumbs(
    t || isNew
      ? [{ label: SECTION_LABELS.teamTemplates, href: "/team-templates" }, { label: t ? t.name : "Nuovo modello" }]
      : null,
  );
  const notFound = (!isNew && !Number.isInteger(id)) || (template.error instanceof ApiError && template.error.status === 404);

  return (
    <div className="mx-auto max-w-screen-xl space-y-6">
      {isNew ? (
        <TemplateEditor />
      ) : notFound ? (
        <p className="text-sm text-muted-foreground">Modello non trovato.</p>
      ) : template.isError ? (
        <p className="text-sm text-danger">Impossibile caricare il modello: {apiErrorMessage(template.error)}</p>
      ) : !t ? (
        <Skeleton className="h-48 w-full" />
      ) : (
        // Rimontato a ogni versione o archiviazione: l'editor riparte dallo stato salvato
        <TemplateEditor key={`${t.id}-${t.version}-${t.archived}`} template={t} dirtyRef={dirtyRef} />
      )}
    </div>
  );
}
