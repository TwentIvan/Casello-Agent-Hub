import { useEffect, useMemo, useState } from "react";
import { Link } from "wouter";
import {
  ApiError,
  getGetNodePairingQueryKey,
  getListNodesQueryKey,
  useApproveNodePairing,
  useDenyNodePairing,
  useGetNodePairing,
  useListNodes,
} from "@workspace/api-client-react";
import { Led, LedDot } from "@/components/brand/led";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Skeleton } from "@/components/ui/skeleton";
import { apiErrorMessage } from "@/lib/api-errors";
import { formatPairCodeInput, isCompletePairCode } from "@/lib/pair-code";

const MAX_NAME = 100;
/** Scelta iniziale, sempre: sostituire un Mac revoca quello vero, quindi va scelto a mano anche se il nome coincide. */
const NEW_NODE = "new";
const NOT_FOUND = "Codice non trovato o scaduto: controlla il codice sul Mac o riapri Botcave Nodo.";

function formatTime(iso: string): string {
  return new Date(iso).toLocaleString("it-IT", { dateStyle: "short", timeStyle: "short" });
}

/**
 * Pagina `/nodes/pair`: l'utente scrive il codice che Botcave Nodo mostra sul Mac e conferma il collegamento. Il codice
 * nell'indirizzo (`?code=`, ancora aperto da Botcave Nodo) si ignora: un link ricevuto da altri non deve portare dritto
 * alla conferma di una richiesta altrui.
 */
export default function NodePairPage() {
  // Il parametro si toglie dall'indirizzo senza leggerlo: niente cronologia o copia-incolla con il codice dentro
  useEffect(() => {
    if (window.location.search) window.history.replaceState(null, "", window.location.pathname);
  }, []);

  const [typed, setTyped] = useState("");
  const [code, setCode] = useState<string | null>(null);

  const pairing = useGetNodePairing(code ?? "", {
    query: { queryKey: getGetNodePairingQueryKey(code ?? ""), enabled: code !== null, retry: false },
  });
  const nodes = useListNodes({ query: { queryKey: getListNodesQueryKey() } });
  const activeNodes = useMemo(() => (nodes.data ?? []).filter((n) => n.status === "active"), [nodes.data]);

  const [name, setName] = useState<string | null>(null);
  const [choice, setChoice] = useState<string>(NEW_NODE);
  const [outcome, setOutcome] = useState<"approved" | "denied" | null>(null);

  const deviceName = pairing.data?.deviceName ?? "";
  const effectiveName = name ?? deviceName;
  const replacing = choice === NEW_NODE ? null : activeNodes.find((n) => String(n.id) === choice) ?? null;

  const notFound = code !== null && pairing.isError && pairing.error instanceof ApiError && pairing.error.status === 404;

  const approve = useApproveNodePairing({ mutation: { onSuccess: () => setOutcome("approved") } });
  const deny = useDenyNodePairing({ mutation: { onSuccess: () => setOutcome("denied") } });

  // Con «Sostituisci» il nome resta quello del nodo esistente (il server ignora `name`)
  const nameValid = replacing !== null || (effectiveName.trim().length > 0 && effectiveName.trim().length <= MAX_NAME);
  const busy = approve.isPending || deny.isPending;
  const error = approve.error ?? deny.error;

  /** Torna al campo del codice, dimenticando la richiesta letta. */
  const changeCode = () => {
    setCode(null);
    setName(null);
    setChoice(NEW_NODE);
    approve.reset();
    deny.reset();
  };

  let body;
  if (outcome === "approved") {
    body = (
      <CardContent className="space-y-3">
        <Led state="ok" label="Mac collegato: torna a Botcave Nodo" />
        <Button asChild variant="outline" size="sm">
          <Link href="/account/mac">Apri i Mac in Account</Link>
        </Button>
      </CardContent>
    );
  } else if (outcome === "denied") {
    body = (
      <CardContent>
        <Led state="idle" label="Collegamento annullato" />
      </CardContent>
    );
  } else if (code === null) {
    body = (
      <CardContent>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (isCompletePairCode(typed)) setCode(formatPairCodeInput(typed));
          }}
        >
          <div className="space-y-2">
            <Label htmlFor="pair-code">Codice mostrato da Botcave Nodo</Label>
            <Input
              id="pair-code"
              value={typed}
              placeholder="XXXX-XXXX"
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              className="font-mono"
              onChange={(e) => setTyped(formatPairCodeInput(e.target.value))}
            />
            <p className="text-sm text-ink-muted">
              Lo trovi nella notifica di Botcave Nodo sul Mac che stai collegando (anche nel Centro notifiche). Scrivilo a mano: non usare
              codici ricevuti da altri.
            </p>
          </div>
          <Button type="submit" disabled={!isCompletePairCode(typed)}>
            Continua
          </Button>
        </form>
      </CardContent>
    );
  } else if (notFound) {
    body = (
      <CardContent className="space-y-3">
        <Led state="ko" label={NOT_FOUND} />
        <Button variant="outline" size="sm" onClick={changeCode}>
          Scrivi un altro codice
        </Button>
      </CardContent>
    );
  } else if (pairing.isError) {
    body = (
      <CardContent className="space-y-3">
        <Led state="ko" label={apiErrorMessage(pairing.error)} />
        <Button variant="outline" size="sm" onClick={changeCode}>
          Scrivi un altro codice
        </Button>
      </CardContent>
    );
  } else if (!pairing.data) {
    body = (
      <CardContent>
        <Skeleton className="h-24 w-full" />
      </CardContent>
    );
  } else {
    const info = pairing.data;
    body = (
      <CardContent>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (!code || !nameValid || busy) return;
            approve.mutate({ code, data: replacing ? { name: replacing.name, replaceNodeId: replacing.id } : { name: effectiveName.trim(), replaceNodeId: null } });
          }}
        >
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
            <dt className="text-label text-ink-muted">Codice</dt>
            <dd className="font-mono">{code}</dd>
            <dt className="text-label text-ink-muted">Dispositivo</dt>
            <dd className="min-w-0 break-words">{info.deviceName}</dd>
            <dt className="text-label text-ink-muted">Indirizzo</dt>
            <dd className="font-mono">{info.requestIp ?? "non noto"}</dd>
            <dt className="text-label text-ink-muted">Richiesta</dt>
            <dd className="font-mono">{formatTime(info.createdAt)}</dd>
            <dt className="text-label text-ink-muted">Versione</dt>
            <dd className="font-mono">
              Botcave Nodo {info.version} · scade alle {new Date(info.expiresAt).toLocaleTimeString("it-IT", { timeStyle: "short" })}
            </dd>
          </dl>
          <p className="rounded-md border p-3 text-sm">
            Conferma solo se hai appena aperto Botcave Nodo su questo Mac e il codice è quello che vedi sul Mac. Il nome del dispositivo lo
            sceglie chi ha avviato il collegamento: controlla anche indirizzo e ora.
          </p>
          <div className="space-y-2">
            <Label htmlFor="pair-name">Nome del Mac</Label>
            <Input
              id="pair-name"
              value={replacing ? replacing.name : effectiveName}
              maxLength={MAX_NAME}
              disabled={replacing !== null}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div className="space-y-2">
            <Label>Collega come</Label>
            <RadioGroup value={choice} onValueChange={setChoice}>
              <div className="flex items-center gap-2">
                <RadioGroupItem value={NEW_NODE} id="pair-new" />
                <Label htmlFor="pair-new" className="font-normal">
                  Nuovo nodo
                </Label>
              </div>
              {activeNodes.map((node) => (
                <div key={node.id} className="flex items-center gap-2">
                  <RadioGroupItem value={String(node.id)} id={`pair-${node.id}`} />
                  <Label htmlFor={`pair-${node.id}`} className="min-w-0 truncate font-normal">
                    Sostituisci {node.name}
                  </Label>
                </div>
              ))}
            </RadioGroup>
            {replacing && (
              <p className="flex items-start gap-2 rounded-md border p-3 text-sm">
                <LedDot state="ask" className="mt-1.5" />
                <span className="min-w-0">
                  Sostituire scollega il Mac «{replacing.name}»: il suo accesso si revoca e i suoi compiti in corso si fermano. Sceglilo
                  solo se questo è davvero lo stesso Mac, reinstallato o ricollegato.
                </span>
              </p>
            )}
          </div>
          {error && <Led state="ko" label={apiErrorMessage(error)} />}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={!nameValid || busy}>
              {approve.isPending ? "Collegamento…" : replacing ? `Sostituisci ${replacing.name}` : "Collega"}
            </Button>
            <Button type="button" variant="outline" disabled={busy} onClick={() => code && deny.mutate({ code })}>
              Annulla
            </Button>
            <Button type="button" variant="ghost" disabled={busy} onClick={changeCode}>
              Cambia codice
            </Button>
          </div>
        </form>
      </CardContent>
    );
  }

  return (
    <div className="mx-auto max-w-xl space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="text-h2">Collega questo Mac</CardTitle>
          <CardDescription>Un Mac collegato esegue con Claude Code i compiti «nodo» delle tue squadre.</CardDescription>
        </CardHeader>
        {body}
      </Card>
    </div>
  );
}
