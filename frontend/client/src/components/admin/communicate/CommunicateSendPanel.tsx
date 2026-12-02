import { useState } from "react";
import { Loader2, Send } from "lucide-react";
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Skeleton } from "@/components/ui/skeleton";
import type { CommunicateRecipientMode } from "@shared/schema";

export type RecipientCounts = {
  participants: number;
  unredeemed: number;
  participantsAndUnredeemed: number;
};

export const COMMUNICATE_MODES: {
  value: CommunicateRecipientMode;
  label: string;
  description: string;
  countKey: keyof RecipientCounts;
}[] = [
  {
    value: "participants",
    label: "Participantes",
    description:
      "Todos com inscrição confirmada (gratuita, paga ou cortesia resgatada).",
    countKey: "participants",
  },
  {
    value: "participants_and_unredeemed",
    label: "Participantes + cortesias não resgatadas",
    description:
      "Quem já tem inscrição confirmada e quem recebeu cortesia mas ainda não resgatou.",
    countKey: "participantsAndUnredeemed",
  },
  {
    value: "unredeemed_only",
    label: "Só cortesias não resgatadas",
    description: "Apenas quem recebeu o convite de cortesia e ainda não resgatou.",
    countKey: "unredeemed",
  },
];

function pluralPeople(n: number) {
  return `${n} ${n === 1 ? "pessoa" : "pessoas"}`;
}

export type CommunicateSendPanelProps = {
  eventTitle: string;
  renderedSubject: string | null;
  counts: RecipientCounts | undefined;
  countsLoading: boolean;
  countsError: boolean;
  mode: CommunicateRecipientMode;
  onModeChange: (mode: CommunicateRecipientMode) => void;
  bodyEmpty: boolean;
  /** The saved template of the CURRENT event is loaded into the draft. */
  templateReady: boolean;
  /** The preview on screen was rendered for exactly the current draft. */
  previewReady: boolean;
  /** Client-side guard message (communicateSendError), or null. */
  guardError: string | null;
  isDirty: boolean;
  testPending: boolean;
  sendPending: boolean;
  onTestSend: () => void;
  /** Resolves true when the send was queued (attachment is then cleared), false on error. */
  onConfirmSend: (attachment: File | null) => Promise<boolean>;
};

export default function CommunicateSendPanel({
  eventTitle,
  renderedSubject,
  counts,
  countsLoading,
  countsError,
  mode,
  onModeChange,
  bodyEmpty,
  templateReady,
  previewReady,
  guardError,
  isDirty,
  testPending,
  sendPending,
  onTestSend,
  onConfirmSend,
}: CommunicateSendPanelProps) {
  const [attachment, setAttachment] = useState<File | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [fileInputKey, setFileInputKey] = useState(0);

  const modeConfig = COMMUNICATE_MODES.find((m) => m.value === mode)!;
  const count = counts ? counts[modeConfig.countKey] : null;

  let blockReason: string | null = null;
  if (countsLoading) blockReason = null;
  else if (countsError) blockReason = "Não foi possível carregar o número de destinatários.";
  else if (bodyEmpty) blockReason = "Escreva a mensagem antes de enviar.";
  else if (guardError) blockReason = guardError;
  else if (count === 0) blockReason = "Não há destinatários neste público.";
  else if (!templateReady) blockReason = null;
  else if (!previewReady) blockReason = "Atualizando prévia…";

  const sendDisabled =
    sendPending || countsLoading || countsError || count === null || bodyEmpty || !!guardError || count === 0 ||
    !templateReady || !previewReady;
  const testDisabled = testPending || sendPending || bodyEmpty || !!guardError || !templateReady;

  return (
    <section
      aria-labelledby="communicate-send-heading"
      className="space-y-5 rounded-lg border bg-card p-6"
    >
      <div>
        <h2 id="communicate-send-heading" className="text-lg font-semibold tracking-tight">
          3. Envio
        </h2>
        <p className="text-sm text-muted-foreground">
          Escolha o público e envie. Teste primeiro para ver o e-mail na sua caixa de entrada.
        </p>
      </div>

      <div className="space-y-3">
        <Label>Público</Label>
        {countsLoading ? (
          <div className="space-y-2">
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
          </div>
        ) : countsError || !counts ? (
          <p className="text-sm text-destructive">
            Não foi possível carregar as contagens de destinatários.
          </p>
        ) : (
          <RadioGroup
            value={mode}
            onValueChange={(v) => onModeChange(v as CommunicateRecipientMode)}
            className="grid gap-3 md:grid-cols-3"
          >
            {COMMUNICATE_MODES.map((m) => {
              const n = counts[m.countKey];
              return (
                <div
                  key={m.value}
                  className="flex items-start gap-3 rounded-lg border p-3 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring"
                >
                  <RadioGroupItem value={m.value} id={`mode-${m.value}`} className="mt-1" />
                  <Label
                    htmlFor={`mode-${m.value}`}
                    className="flex flex-1 cursor-pointer flex-col gap-0.5 font-normal leading-snug"
                  >
                    <span className="font-medium">{m.label}</span>
                    <span className="text-sm tabular-nums">{pluralPeople(n)}</span>
                    <span className="text-xs text-muted-foreground">{m.description}</span>
                  </Label>
                </div>
              );
            })}
          </RadioGroup>
        )}
      </div>

      <div className="max-w-md space-y-2">
        <Label htmlFor="communicate-attachment">Anexo (opcional)</Label>
        <div className="flex items-center gap-2">
          <Input
            key={fileInputKey}
            id="communicate-attachment"
            type="file"
            disabled={sendPending}
            onChange={(e) => setAttachment(e.target.files?.[0] ?? null)}
          />
          {attachment ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={sendPending}
              onClick={() => {
                setAttachment(null);
                setFileInputKey((k) => k + 1);
              }}
            >
              Remover anexo
            </Button>
          ) : null}
        </div>
      </div>

      <div className="flex flex-col-reverse gap-3 border-t pt-4 sm:flex-row sm:flex-wrap sm:items-center sm:justify-end">
        {blockReason ? (
          <p className="mr-auto text-sm text-destructive" aria-live="polite">
            {blockReason}
          </p>
        ) : null}
        <Button
          type="button"
          variant="outline"
          className="w-full sm:w-auto"
          disabled={testDisabled}
          onClick={onTestSend}
        >
          {testPending ? (
            <>
              <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
              Enviando teste…
            </>
          ) : (
            "Enviar teste para mim"
          )}
        </Button>
        <Button
          type="button"
          className="w-full sm:w-auto"
          disabled={sendDisabled}
          onClick={() => setConfirmOpen(true)}
        >
          {sendPending ? (
            <>
              <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
              Enviando…
            </>
          ) : (
            <>
              <Send className="mr-2 h-4 w-4" aria-hidden="true" />
              {count !== null ? `Enviar para ${pluralPeople(count)}` : "Enviar"}
            </>
          )}
        </Button>
      </div>

      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Enviar comunicado?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-3 text-sm">
                <dl className="grid grid-cols-[5rem_1fr] gap-x-3 gap-y-1">
                  <dt className="text-right text-muted-foreground">Evento</dt>
                  <dd className="text-foreground">{eventTitle}</dd>
                  <dt className="text-right text-muted-foreground">Assunto</dt>
                  <dd className="break-words text-foreground">{renderedSubject ?? "—"}</dd>
                  <dt className="text-right text-muted-foreground">Público</dt>
                  <dd className="text-foreground">
                    {modeConfig.label} —{" "}
                    <span className="font-semibold text-foreground">
                      {count !== null ? pluralPeople(count) : "—"}
                    </span>
                  </dd>
                  {attachment ? (
                    <>
                      <dt className="text-right text-muted-foreground">Anexo</dt>
                      <dd className="break-words text-foreground">{attachment.name}</dd>
                    </>
                  ) : null}
                </dl>
                {isDirty ? (
                  <p>As alterações não salvas serão salvas antes do envio.</p>
                ) : null}
                <p className="font-medium text-destructive">
                  O envio não pode ser desfeito depois de confirmado.
                </p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirmOpen(false);
                void onConfirmSend(attachment).then((ok) => {
                  if (!ok) return;
                  setAttachment(null);
                  setFileInputKey((k) => k + 1);
                  setConfirmOpen(false);
                });
              }}
            >
              {count !== null ? `Enviar para ${pluralPeople(count)}` : "Enviar"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
