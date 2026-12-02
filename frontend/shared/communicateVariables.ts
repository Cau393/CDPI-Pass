/**
 * Comunicado (event announcement / reminder) e-mail: the variables an admin can
 * put in the subject or body, the send guard, and the reminder starter text.
 *
 * Shared by the server (render + guard on preview, test-send, send, worker) and
 * the admin screen (variable chips, inline warning, starter), so both sides
 * agree on what a template may contain and when it may be sent.
 */
import type { CommunicateRecipientMode } from "./schema";

export type CommunicateVariableKey =
  | "nome"
  | "evento"
  | "data"
  | "horario"
  | "local"
  | "link_acesso";

export type CommunicateVariable = {
  key: CommunicateVariableKey;
  /** Literal placeholder as typed in the template, e.g. `{nome}`. */
  tag: `{${CommunicateVariableKey}}`;
  label: string;
  description: string;
  example: string;
  /** Only meaningful for online events (renders empty on presencial). */
  onlineOnly: boolean;
};

export const COMMUNICATE_VARIABLES: readonly CommunicateVariable[] = [
  {
    key: "nome",
    tag: "{nome}",
    label: "Nome",
    description: "Nome do destinatário",
    example: "Maria Clara Santos",
    onlineOnly: false,
  },
  {
    key: "evento",
    tag: "{evento}",
    label: "Evento",
    description: "Título do evento",
    example: "Workshop Indústria 5.0",
    onlineOnly: false,
  },
  {
    key: "data",
    tag: "{data}",
    label: "Data",
    description: "Data do evento (DD/MM/AAAA)",
    example: "15/11/2026",
    onlineOnly: false,
  },
  {
    key: "horario",
    tag: "{horario}",
    label: "Horário",
    description: "Hora de início, horário de Brasília (HH:mm)",
    example: "19:30",
    onlineOnly: false,
  },
  {
    key: "local",
    tag: "{local}",
    label: "Local",
    description: "Endereço do evento, ou “Online”",
    example: "Av. Paulista, 1000 — São Paulo",
    onlineOnly: false,
  },
  {
    key: "link_acesso",
    tag: "{link_acesso}",
    label: "Link de acesso",
    description:
      "Link da reunião e senha (só eventos online; só para participantes com ingresso)",
    example: "https://meet.example.com/abc (senha: 1234)",
    onlineOnly: true,
  },
] as const;

export const ACCESS_LINK_TAG = "{link_acesso}" as const;

/** True when the subject or body references the meeting access link. */
export function templateUsesAccessLink(subject: string, body: string): boolean {
  return subject.includes(ACCESS_LINK_TAG) || body.includes(ACCESS_LINK_TAG);
}

/**
 * Why this template may not be sent (pt-BR, shown to the admin), or null.
 *
 * The meeting link is secret (ADR-010): it may only reach people who already
 * hold a confirmed ticket, so it is refused when the audience includes
 * unredeemed courtesy links, and it is meaningless on a presencial event.
 * `mode` is optional so the preview can check the event-level rule alone.
 */
export function communicateSendError(input: {
  modality: string | null | undefined;
  mode?: CommunicateRecipientMode;
  subject: string;
  body: string;
}): string | null {
  if (!templateUsesAccessLink(input.subject, input.body)) return null;
  if (input.modality !== "online") {
    return "{link_acesso} só existe em eventos online. Remova a variável para enviar este comunicado.";
  }
  if (input.mode !== undefined && input.mode !== "participants") {
    return "{link_acesso} só pode ser enviado para Participantes (quem já tem ingresso). Escolha o público “Participantes” ou remova a variável.";
  }
  return null;
}

/** Editable starter for an event reminder, worded for the event's modality. */
export function reminderStarter(modality: string | null | undefined): {
  subject: string;
  body: string;
} {
  const subject = "Lembrete: {evento} — {data}, às {horario}";
  const opening =
    "<p>Olá, {nome}!</p>" +
    "<p>Este é um lembrete de que <strong>{evento}</strong> acontece em <strong>{data}, às {horario}</strong> (horário de Brasília).</p>";
  const closing = "<p>Até lá!</p>";
  if (modality === "online") {
    return {
      subject,
      body:
        opening +
        "<p><strong>Acesso:</strong> {link_acesso}</p>" +
        "<p>O link também está em <em>Meus Ingressos</em>, no CDPI Pass.</p>" +
        closing,
    };
  }
  return {
    subject,
    body:
      opening +
      "<p><strong>Local:</strong> {local}</p>" +
      "<p>Seu ingresso com QR Code está no e-mail de confirmação e em <em>Meus Ingressos</em>, no CDPI Pass. Apresente-o na entrada.</p>" +
      closing,
  };
}

/** POST /api/admin/events/:eventId/communicate-preview */
export type CommunicatePreviewRequest = {
  subject: string;
  body: string;
  mode?: CommunicateRecipientMode;
};
export type CommunicatePreviewResponse = {
  /** Rendered subject, exactly as the recipient sees it. */
  subject: string;
  /** Full e-mail HTML document, exactly as sent (render in a sandboxed iframe). */
  html: string;
  /** `communicateSendError` for this draft + mode, or null. */
  warning: string | null;
};

/** POST /api/admin/events/:eventId/communicate-test-send */
export type CommunicateTestSendRequest = { subject: string; body: string };
export type CommunicateTestSendResponse = { sentTo: string };
