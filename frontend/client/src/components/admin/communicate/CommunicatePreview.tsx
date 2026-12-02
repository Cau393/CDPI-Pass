import { useState } from "react";
import { AlertTriangle, Loader2, Monitor, Smartphone } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import type { CommunicatePreviewResponse } from "@shared/communicateVariables";

export type CommunicatePreviewProps = {
  data: CommunicatePreviewResponse | undefined;
  /** First load, nothing to show yet. */
  isLoading: boolean;
  /** Refreshing while a previous preview is still on screen. */
  isRefreshing: boolean;
  error: string | null;
  /** No draft to render yet (empty body). */
  isEmptyDraft: boolean;
  /** Optional section heading rendered at the left of the header row. */
  title?: string;
};

export default function CommunicatePreview({
  data,
  isLoading,
  isRefreshing,
  error,
  isEmptyDraft,
  title,
}: CommunicatePreviewProps) {
  const [device, setDevice] = useState<"desktop" | "mobile">("desktop");

  return (
    <div className="space-y-3">
      {data?.warning ? (
        <Alert variant="destructive">
          <AlertTriangle className="h-4 w-4" />
          <AlertDescription>{data.warning}</AlertDescription>
        </Alert>
      ) : null}

      <div className="flex items-center justify-between gap-3">
        {title ? (
          <h2 id="communicate-preview-heading" className="text-lg font-semibold tracking-tight">
            {title}
          </h2>
        ) : null}
        <div className="ml-auto flex items-center gap-3">
          <div className="text-xs text-muted-foreground" aria-live="polite">
            {isRefreshing ? (
              <span className="inline-flex items-center gap-1.5">
                <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                Atualizando…
              </span>
            ) : null}
          </div>
          <ToggleGroup
            type="single"
            variant="outline"
            size="sm"
            value={device}
            onValueChange={(v) => {
              if (v === "desktop" || v === "mobile") setDevice(v);
            }}
            aria-label="Tamanho da prévia"
          >
            <ToggleGroupItem value="desktop" aria-label="Desktop">
              <Monitor className="mr-1.5 h-4 w-4" aria-hidden="true" />
              Desktop
            </ToggleGroupItem>
            <ToggleGroupItem value="mobile" aria-label="Celular">
              <Smartphone className="mr-1.5 h-4 w-4" aria-hidden="true" />
              Celular
            </ToggleGroupItem>
          </ToggleGroup>
        </div>
      </div>

      <dl className="grid grid-cols-[auto_1fr] gap-x-2 text-sm">
        <dt className="text-muted-foreground">De</dt>
        <dd className="text-foreground">CDPI Pass</dd>
        <dt className="text-muted-foreground">Assunto</dt>
        <dd className="line-clamp-2 break-words text-foreground" title={data?.subject}>
          {data?.subject ?? "—"}
        </dd>
      </dl>

      {error ? (
        <Alert variant="destructive">
          <AlertDescription>
            Não foi possível gerar a prévia. {error}
          </AlertDescription>
        </Alert>
      ) : null}

      {isEmptyDraft && !data ? (
        <div className="flex h-[640px] items-center justify-center rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground">
          A prévia aparece assim que a mensagem tiver conteúdo.
        </div>
      ) : isLoading && !data ? (
        <Skeleton className="h-[640px] w-full" />
      ) : data ? (
        <div className="flex justify-center rounded-md border bg-muted/30">
          <iframe
            title="Prévia do e-mail"
            sandbox=""
            srcDoc={data.html}
            className="h-[640px] border-0 bg-white"
            style={{ width: device === "mobile" ? 375 : "100%", maxWidth: "100%" }}
          />
        </div>
      ) : null}
    </div>
  );
}
