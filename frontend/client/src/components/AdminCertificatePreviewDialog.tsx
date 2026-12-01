import { useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { apiRequest } from "@/lib/queryClient";

interface AdminEventRow {
  id: string;
  title: string;
  date: string;
  certificateTemplateUrl?: string | null;
}

const EVENT_TZ = "America/Sao_Paulo";

const formatEventDate = (date: string) =>
  new Date(date).toLocaleString("pt-BR", {
    timeZone: EVENT_TZ,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

const GENERIC_ERROR = "Não foi possível gerar a prévia. Tente novamente em instantes.";

/**
 * apiRequest throws `${status}: ${body}`. Show the server's message/detail when the body is JSON;
 * anything else (e.g. an HTML 502/504 page from a proxy) becomes a generic message.
 */
function errorText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const idx = raw.indexOf(": ");
  const body = (idx >= 0 ? raw.slice(idx + 2) : raw).trim();
  try {
    const parsed = JSON.parse(body) as { message?: string; detail?: string };
    return parsed.message ?? parsed.detail ?? GENERIC_ERROR;
  } catch {
    return GENERIC_ERROR;
  }
}

/** Admin-only: render the real certificate PDF for an upcoming event. Nothing is saved server-side. */
export function AdminCertificatePreviewDialog() {
  const [open, setOpen] = useState(false);
  const [eventId, setEventId] = useState("");

  const { data: events = [], isLoading, isError } = useQuery<AdminEventRow[]>({
    queryKey: ["/api/admin/events"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/events")).json(),
    enabled: open,
    // A template uploaded moments ago must show up: the global default is staleTime Infinity.
    staleTime: 0,
    refetchOnMount: "always",
  });

  // "Now" is taken each time the dialog opens, not once per `events` change.
  const openedAt = useMemo(() => (open ? Date.now() : 0), [open]);
  const upcoming = useMemo(() => {
    const now = openedAt;
    return events
      .filter((e) => new Date(e.date).getTime() > now)
      .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
  }, [events, openedAt]);

  const preview = useMutation({
    mutationFn: async (id: string) => {
      const res = await apiRequest("POST", "/api/admin/certificates/preview", { eventId: id });
      return (await res.json()) as { certificateUrl: string };
    },
  });

  const pickEvent = (id: string) => {
    setEventId(id);
    preview.reset();
  };

  const handleOpenChange = (next: boolean) => {
    if (!next && preview.isPending) return; // keep the dialog while the PDF is being generated
    setOpen(next);
    if (!next) {
      setEventId("");
      preview.reset();
    }
  };

  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)}>
        Visualizar Certificado
      </Button>
      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Visualizar Certificado</DialogTitle>
            <DialogDescription>
              Gera uma prévia do certificado de um evento futuro com o nome da sua conta. Nada é
              salvo.
            </DialogDescription>
          </DialogHeader>

          {isLoading ? (
            <p className="text-sm text-muted-foreground">Carregando eventos…</p>
          ) : isError ? (
            <p role="alert" className="text-sm text-destructive">
              Não foi possível carregar os eventos.
            </p>
          ) : upcoming.length === 0 ? (
            <p className="text-sm text-muted-foreground">Nenhum evento futuro encontrado.</p>
          ) : (
            <RadioGroup aria-label="Eventos futuros" className="max-h-64 overflow-y-auto pr-1" value={eventId} onValueChange={pickEvent} disabled={preview.isPending}>
              {upcoming.map((e) => {
                const hasTemplate = Boolean(e.certificateTemplateUrl?.trim());
                return (
                  <div key={e.id} className="flex items-center gap-2">
                    <RadioGroupItem
                      value={e.id}
                      id={`cert-preview-${e.id}`}
                      disabled={!hasTemplate || preview.isPending}
                    />
                    <Label htmlFor={`cert-preview-${e.id}`} className="font-normal">
                      {e.title} · {formatEventDate(e.date)}
                      {!hasTemplate && " (sem template)"}
                    </Label>
                  </div>
                );
              })}
            </RadioGroup>
          )}

          <div className="space-y-2">
            <Button
              onClick={() => preview.mutate(eventId)}
              disabled={!eventId || preview.isPending}
            >
              Gerar prévia
            </Button>
            {preview.isPending && (
              <p className="text-sm text-muted-foreground">Gerando… pode levar até 40 segundos</p>
            )}
            {preview.isError && (
              <p role="alert" className="text-sm text-destructive">
                {errorText(preview.error)}
              </p>
            )}
            {preview.data && (
              <a
                href={preview.data.certificateUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="block text-sm font-medium text-primary underline"
              >
                Abrir certificado
              </a>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
