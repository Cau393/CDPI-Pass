import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearch } from "wouter";
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Loader2, Save } from "lucide-react";
import EventSelector from "@/components/admin/EventSelector";
import CommunicateEditor from "@/components/admin/communicate/CommunicateEditor";
import CommunicatePreview from "@/components/admin/communicate/CommunicatePreview";
import CommunicateSendPanel, {
  type RecipientCounts,
} from "@/components/admin/communicate/CommunicateSendPanel";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useToast } from "@/hooks/use-toast";
import { apiRequest } from "@/lib/queryClient";
import {
  communicateSendError,
  type CommunicatePreviewResponse,
  type CommunicateTestSendResponse,
} from "@shared/communicateVariables";
import type { CommunicateRecipientMode, Event } from "@shared/schema";

const PREVIEW_DEBOUNCE_MS = 600;

/** apiRequest throws `<status>: <body>`; pull the server's `message ?? error`. */
function errorMessage(err: unknown, fallback = "Algo deu errado."): string {
  if (!(err instanceof Error)) return fallback;
  const m = /^\d{3}: ([\s\S]*)$/.exec(err.message);
  const raw = m ? m[1] : err.message;
  try {
    const parsed = JSON.parse(raw) as { message?: string; error?: string };
    return parsed.message ?? parsed.error ?? fallback;
  } catch {
    return raw || fallback;
  }
}

function normalizeBody(html: string): string {
  const stripped = html.replace(/\s/g, "");
  return stripped === "<p></p>" || stripped === "" ? "" : html;
}

function useIsDesktop(): boolean {
  const query = "(min-width: 1280px)";
  const [matches, setMatches] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(query).matches
      : true,
  );
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia(query);
    const handler = () => setMatches(mql.matches);
    handler();
    mql.addEventListener("change", handler);
    return () => mql.removeEventListener("change", handler);
  }, []);
  return matches;
}

function eventFacts(ev: Event, participants: number | undefined): string {
  const d = ev.date instanceof Date ? ev.date : new Date(ev.date as unknown as string);
  const parts: string[] = [];
  if (!Number.isNaN(d.getTime())) {
    parts.push(
      new Intl.DateTimeFormat("pt-BR", {
        timeZone: "America/Sao_Paulo",
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
      }).format(d),
    );
    parts.push(
      new Intl.DateTimeFormat("pt-BR", {
        timeZone: "America/Sao_Paulo",
        hour: "2-digit",
        minute: "2-digit",
      }).format(d),
    );
  }
  parts.push(ev.modality === "online" ? "Online" : "Presencial");
  if (participants !== undefined) {
    parts.push(`${participants} ${participants === 1 ? "participante" : "participantes"}`);
  }
  return parts.join(" · ");
}

type Draft = {
  eventId: string | null;
  rev: number;
  subject: string;
  body: string;
  mode: CommunicateRecipientMode;
};

export default function AdminCommunicateMassSendPage() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const search = useSearch();
  const isDesktop = useIsDesktop();

  const [selectedId, setSelectedId] = useState<string | null>(() =>
    new URLSearchParams(search.startsWith("?") ? search.slice(1) : search).get("evento"),
  );
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [isDirty, setIsDirty] = useState(false);
  const [rev, setRev] = useState(0);
  const [mode, setMode] = useState<CommunicateRecipientMode>("participants");
  const [mobileTab, setMobileTab] = useState("editar");
  const [pendingEvent, setPendingEvent] = useState<Event | null>(null);

  const { data: events } = useQuery<Event[]>({ queryKey: ["/api/admin/events"] });
  const selectedEvent = useMemo(
    () => events?.find((e) => e.id === selectedId) ?? null,
    [events, selectedId],
  );
  const eventId = selectedEvent?.id ?? null;
  const modality = selectedEvent?.modality;

  /* ---------- saved template ---------- */
  const templateKeyFor = (id: string | null) =>
    ["/api/admin/events", id, "communicate-template"] as const;
  const templateKey = templateKeyFor(eventId);
  const template = useQuery<{ body: string; subject: string }>({
    queryKey: templateKey,
    queryFn: async () => {
      const res = await apiRequest("GET", `/api/admin/events/${eventId}/communicate-template`);
      return (await res.json()) as { body: string; subject: string };
    },
    enabled: !!eventId,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const templateMissing = template.isError && /^404/.test(template.error.message);
  const templateLoaded = !!template.data || templateMissing;
  const templateLoadFailed = template.isError && !templateMissing;

  // The draft always belongs to one event. On an event change reset it
  // synchronously (during render) so the previous event's text can never be
  // paired with the new event id, and mark the new template as not loaded yet.
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  const [prevEventId, setPrevEventId] = useState<string | null>(eventId);
  if (prevEventId !== eventId) {
    setPrevEventId(eventId);
    setSubject("");
    setBody("");
    setIsDirty(false);
    setLoadedFor(null);
    setRev((r) => r + 1);
  }
  // Load the saved template into the draft once per event (never overwrite edits).
  useEffect(() => {
    if (!eventId || !templateLoaded || loadedFor === eventId) return;
    setSubject(template.data?.subject ?? "");
    setBody(normalizeBody(template.data?.body ?? ""));
    setIsDirty(false);
    setRev((r) => r + 1);
    setLoadedFor(eventId);
  }, [eventId, templateLoaded, template.data, loadedFor]);
  // The draft is editable/sendable only once the CURRENT event's template is in it.
  const draftReady = !!eventId && templateLoaded && loadedFor === eventId;

  /* ---------- counts ---------- */
  const countsQuery = useQuery<RecipientCounts>({
    queryKey: ["/api/admin/events", eventId, "communicate-recipient-counts"],
    queryFn: async () => {
      const res = await apiRequest(
        "GET",
        `/api/admin/events/${eventId}/communicate-recipient-counts`,
      );
      return (await res.json()) as RecipientCounts;
    },
    enabled: !!eventId,
    retry: false,
  });

  /* ---------- preview (debounced) ---------- */
  const draft: Draft = { eventId, rev, subject, body, mode };
  const [debounced, setDebounced] = useState<Draft>(draft);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(draft), PREVIEW_DEBOUNCE_MS);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eventId, rev, subject, body, mode]);
  // Event change / template load / starter apply: refresh immediately.
  const previewDraft =
    debounced.eventId === draft.eventId && debounced.rev === draft.rev ? debounced : draft;

  const previewEnabled = !!eventId && draftReady && previewDraft.body !== "";
  const preview = useQuery<CommunicatePreviewResponse>({
    queryKey: [
      "communicate-preview",
      previewDraft.eventId,
      previewDraft.subject,
      previewDraft.body,
      previewDraft.mode,
    ],
    queryFn: async () => {
      const res = await apiRequest(
        "POST",
        `/api/admin/events/${previewDraft.eventId}/communicate-preview`,
        { subject: previewDraft.subject, body: previewDraft.body, mode: previewDraft.mode },
      );
      return (await res.json()) as CommunicatePreviewResponse;
    },
    enabled: previewEnabled,
    // Keep the old preview on screen only while editing the SAME event.
    placeholderData: (prev, prevQuery) =>
      prevQuery?.queryKey[1] === previewDraft.eventId ? keepPreviousData(prev) : undefined,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const previewData = previewEnabled || preview.data ? preview.data : undefined;
  // The preview response is "current" only when it was rendered for exactly the
  // draft on screen (same event, subject, body, mode; not a placeholder).
  const previewCurrent =
    previewEnabled &&
    !!preview.data &&
    !preview.isPlaceholderData &&
    previewDraft.eventId === eventId &&
    previewDraft.subject === subject &&
    previewDraft.body === body &&
    previewDraft.mode === mode;
  const previewReady = previewCurrent || (previewEnabled && preview.isError && !preview.isFetching);

  /* ---------- mutations ---------- */
  type SaveSnapshot = { eventId: string | null; subject: string; body: string };
  const latest = useRef<SaveSnapshot>({ eventId, subject, body });
  latest.current = { eventId, subject, body };

  const saveMutation = useMutation({
    mutationFn: async (snap: SaveSnapshot) => {
      await apiRequest("PATCH", `/api/admin/events/${snap.eventId}/communicate-template`, {
        body: snap.body,
        subject: snap.subject,
      });
    },
    onSuccess: (_data, snap) => {
      // The server now holds the snapshot: always reflect that in the cache.
      queryClient.setQueryData(templateKeyFor(snap.eventId), {
        body: snap.body,
        subject: snap.subject,
      });
      // Only mark clean when nothing changed while the request was in flight.
      const cur = latest.current;
      if (
        cur.eventId === snap.eventId &&
        cur.subject === snap.subject &&
        cur.body === snap.body
      ) {
        setIsDirty(false);
      }
    },
  });

  const handleSave = async () => {
    try {
      await saveMutation.mutateAsync({ eventId, subject, body });
      toast({ title: "Comunicado salvo" });
    } catch (err) {
      toast({
        title: "Erro ao salvar",
        description: errorMessage(err),
        variant: "destructive",
      });
    }
  };

  const testMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest(
        "POST",
        `/api/admin/events/${eventId}/communicate-test-send`,
        { subject, body },
      );
      return (await res.json()) as CommunicateTestSendResponse;
    },
    onSuccess: (r) =>
      toast({ title: `E-mail de teste enviado para ${r.sentTo}` }),
    onError: (err) =>
      toast({
        title: "Erro ao enviar teste",
        description: errorMessage(err),
        variant: "destructive",
      }),
  });

  const sendMutation = useMutation({
    mutationFn: async (attachment: File | null) => {
      if (isDirty) await saveMutation.mutateAsync({ eventId, subject, body });
      const formData = new FormData();
      formData.append("recipientMode", mode);
      if (attachment) formData.append("attachment", attachment);
      await apiRequest("POST", `/api/admin/events/${eventId}/communicate-send`, formData);
    },
    onSuccess: () =>
      toast({
        title: "Comunicado enfileirado",
        description: "Os e-mails serão enviados em breve.",
      }),
    onError: (err) =>
      toast({
        title: "Erro ao enfileirar",
        description: errorMessage(err),
        variant: "destructive",
      }),
  });

  const handleEventSelect = useCallback(
    (ev: Event) => {
      if (ev.id === eventId) return;
      if (isDirty) setPendingEvent(ev);
      else setSelectedId(ev.id);
    },
    [eventId, isDirty],
  );

  /* ---------- editor wiring ---------- */
  const handleBodyChange = useCallback((html: string) => {
    setBody(normalizeBody(html));
    setIsDirty(true);
  }, []);
  const handleSubjectChange = useCallback((v: string) => {
    setSubject(v);
    setIsDirty(true);
  }, []);
  const handleStarter = useCallback((s: { subject: string; body: string }) => {
    setSubject(s.subject);
    setBody(s.body);
    setIsDirty(true);
    setRev((r) => r + 1);
  }, []);

  useEffect(() => {
    const handler = (e: BeforeUnloadEvent) => {
      if (isDirty) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [isDirty]);

  const guardError = selectedEvent
    ? communicateSendError({ modality, mode, subject, body })
    : null;

  const editor = selectedEvent ? (
    <CommunicateEditor
      key={selectedEvent.id}
      modality={modality}
      subject={subject}
      onSubjectChange={handleSubjectChange}
      body={body}
      onBodyChange={handleBodyChange}
      syncNonce={rev}
      loading={!draftReady && !templateLoadFailed}
      readOnly={!draftReady || sendMutation.isPending}
      onApplyStarter={handleStarter}
    />
  ) : null;

  const previewPane = (
    <CommunicatePreview
      data={previewData}
      isLoading={previewEnabled && preview.isLoading}
      isRefreshing={previewEnabled && preview.isFetching && !!preview.data}
      error={preview.isError ? errorMessage(preview.error) : null}
      isEmptyDraft={body === ""}
      title={isDesktop ? "2. Prévia" : undefined}
    />
  );

  const saveBar = (
    <div className="flex items-center justify-between gap-3 border-t pt-3">
      <p
        className="flex items-center gap-2 text-sm text-muted-foreground"
        aria-live="polite"
      >
        <span
          className="h-2 w-2 shrink-0 rounded-full bg-muted-foreground/50"
          aria-hidden="true"
        />
        {isDirty ? "Rascunho não salvo" : "Salvo"}
      </p>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => void handleSave()}
        disabled={saveMutation.isPending || !isDirty || !draftReady}
      >
        {saveMutation.isPending ? (
          <>
            <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
            Salvando…
          </>
        ) : (
          <>
            <Save className="mr-2 h-4 w-4" aria-hidden="true" />
            Salvar
          </>
        )}
      </Button>
    </div>
  );

  const messageColumn = (
    <div className="space-y-4">
      {editor}
      {saveBar}
    </div>
  );

  return (
    <div className="mx-auto max-w-6xl px-4 py-8">
      <Breadcrumb className="mb-4">
        <BreadcrumbList>
          <BreadcrumbItem>Admin</BreadcrumbItem>
          <BreadcrumbSeparator />
          <BreadcrumbItem>
            <BreadcrumbPage>Comunicado</BreadcrumbPage>
          </BreadcrumbItem>
        </BreadcrumbList>
      </Breadcrumb>

      <div className="mb-6">
        <h1 className="text-2xl font-bold tracking-tight">Comunicado</h1>
        <p className="text-sm text-muted-foreground">
          Escreva, confira a prévia e envie um e-mail para os inscritos de um evento.
        </p>
      </div>

      <div className="mb-8 flex min-w-0 flex-col gap-2">
        <Label>Evento</Label>
        <div className="flex min-w-0 flex-col gap-2 md:flex-row md:items-end md:gap-4">
          <div className="w-full min-w-0 md:max-w-xl">
            <EventSelector value={eventId} onSelect={handleEventSelect} />
          </div>
          {selectedEvent ? (
            <p className="text-sm text-muted-foreground md:pb-2">
              {eventFacts(selectedEvent, countsQuery.data?.participants)}
            </p>
          ) : null}
        </div>
      </div>

      {!selectedEvent ? (
        <ol className="grid gap-4 rounded-lg border border-dashed p-6 text-sm sm:grid-cols-3">
          {[
            ["1", "Escolha o evento", "Selecione acima o evento que vai receber o e-mail."],
            ["2", "Escreva e confira a prévia", "Veja o e-mail exatamente como será enviado."],
            ["3", "Envie", "Mande um teste para você e depois envie ao público escolhido."],
          ].map(([n, title, text]) => (
            <li key={n} className="space-y-1">
              <p className="font-medium">
                {n}. {title}
              </p>
              <p className="text-muted-foreground">{text}</p>
            </li>
          ))}
        </ol>
      ) : (
        <div className="space-y-8">
          {templateLoadFailed ? (
            <p className="text-sm text-destructive" role="alert">
              Não foi possível carregar o comunicado salvo. {errorMessage(template.error)}
            </p>
          ) : null}

          {isDesktop ? (
            <div className="grid gap-8 xl:grid-cols-12">
              <section className="space-y-3 xl:col-span-7" aria-labelledby="communicate-message-heading">
                <h2 id="communicate-message-heading" className="text-lg font-semibold tracking-tight">
                  1. Mensagem
                </h2>
                {messageColumn}
              </section>
              <section
                className="space-y-3 xl:sticky xl:top-6 xl:col-span-5 xl:self-start"
                aria-labelledby="communicate-preview-heading"
              >
                {previewPane}
              </section>
            </div>
          ) : (
            <Tabs value={mobileTab} onValueChange={setMobileTab}>
              <TabsList className="grid w-full grid-cols-2">
                <TabsTrigger value="editar">1. Mensagem</TabsTrigger>
                <TabsTrigger value="previa">2. Prévia</TabsTrigger>
              </TabsList>
              <TabsContent
                value="editar"
                forceMount
                className="mt-4 data-[state=inactive]:hidden"
              >
                {messageColumn}
              </TabsContent>
              <TabsContent
                value="previa"
                forceMount
                className="mt-4 data-[state=inactive]:hidden"
              >
                {previewPane}
              </TabsContent>
            </Tabs>
          )}

          <CommunicateSendPanel
            key={selectedEvent.id}
            eventTitle={selectedEvent.title}
            renderedSubject={previewCurrent ? (previewData?.subject ?? null) : (subject || null)}
            templateReady={draftReady}
            previewReady={previewReady}
            counts={countsQuery.data}
            countsLoading={countsQuery.isLoading}
            countsError={countsQuery.isError}
            mode={mode}
            onModeChange={setMode}
            bodyEmpty={body === ""}
            guardError={guardError}
            isDirty={isDirty}
            testPending={testMutation.isPending}
            sendPending={sendMutation.isPending}
            onTestSend={() => testMutation.mutate()}
            onConfirmSend={async (file) => {
              try {
                await sendMutation.mutateAsync(file);
                return true;
              } catch {
                return false;
              }
            }}
          />
        </div>
      )}

      <AlertDialog
        open={pendingEvent !== null}
        onOpenChange={(open) => {
          if (!open) setPendingEvent(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Descartar alterações?</AlertDialogTitle>
            <AlertDialogDescription>
              O texto deste evento ainda não foi salvo.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Continuar editando</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (pendingEvent) {
                  setIsDirty(false);
                  setSelectedId(pendingEvent.id);
                }
                setPendingEvent(null);
              }}
            >
              Descartar e trocar
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
