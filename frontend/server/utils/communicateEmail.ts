/**
 * Comunicado e-mail rendering. One pure pipeline shared by the admin preview,
 * the test send and the worker, so what the admin sees is what recipients get.
 */
import { EMAIL_CONTACT_FOOTER_HTML, EMAIL_CONTACT_LINE } from "@shared/contact";
import { publicEventLocationLabel, isOnlineEvent } from "@shared/eventModality";
import { escapeHtml } from "./escapeHtml";
import { courtesyMessageHtmlToPlainText } from "./htmlToPlainText";
import { migrateTemplateContactInfo } from "./migrateTemplateContactInfo";
import { renderTemplate } from "./templateRenderer";

export const DEFAULT_COMMUNICATE_SUBJECT = "Comunicado — CDPI Pass";

export type CommunicateEvent = {
  title: string;
  date: Date | string | number;
  location?: string | null;
  modality?: string | null;
  meetingUrl?: string | null;
  meetingPassword?: string | null;
};

const TZ = "America/Sao_Paulo";

function formatDate(date: Date): string {
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone: TZ,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(date);
}

function formatTime(date: Date): string {
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone: TZ,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(date);
}

/** `html` values are escaped (for the body); `text` values are raw (for the subject). */
export function buildCommunicateVariables(
  event: CommunicateEvent,
  recipientName: string,
): { html: Record<string, string>; text: Record<string, string> } {
  const date = event.date instanceof Date ? event.date : new Date(event.date);
  const data = formatDate(date);
  const horario = formatTime(date);
  const local = publicEventLocationLabel(event);

  let linkHtml = "";
  let linkText = "";
  const url = event.meetingUrl?.trim() ?? "";
  if (isOnlineEvent(event) && url) {
    const pw = event.meetingPassword?.trim() ?? "";
    // Only http(s) becomes a link; anything else is shown as plain text.
    linkHtml = /^https?:\/\//i.test(url)
      ? `<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>`
      : escapeHtml(url);
    linkText = url;
    if (pw) {
      linkHtml += `<br>Senha: ${escapeHtml(pw)}`;
      linkText += ` (senha: ${pw})`;
    }
  }

  const text: Record<string, string> = {
    nome: recipientName,
    evento: event.title,
    data,
    horario,
    local,
    link_acesso: linkText,
  };
  const html: Record<string, string> = {
    nome: escapeHtml(recipientName),
    evento: escapeHtml(event.title),
    data: escapeHtml(data),
    horario: escapeHtml(horario),
    local: escapeHtml(local),
    link_acesso: linkHtml,
  };
  return { html, text };
}

/** Pure: wraps the message box in the Comunicado shell. */
export function buildCommunicateEmail(
  messageBoxHtml: string,
  renderedSubject: string | null | undefined,
): { subject: string; html: string; text: string } {
  const subject =
    renderedSubject != null && String(renderedSubject).trim() !== ""
      ? String(renderedSubject).trim()
      : DEFAULT_COMMUNICATE_SUBJECT;
  const messageInner = messageBoxHtml.trim() !== "" ? messageBoxHtml : "<p></p>";
  const html = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <title>${escapeHtml(subject)}</title>
        <style>
          body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; margin: 0; padding: 0; }
          .container { max-width: 600px; margin: 0 auto; padding: 20px; }
          .header { background: #0F4C75; color: white; padding: 20px; text-align: center; }
          .content { padding: 20px; background: #f9f9f9; text-align: center; }
          .message-box { text-align: left; margin: 20px 0; }
          .footer { text-align: center; color: #666; font-size: 12px; margin-top: 20px; }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="header">
            <h1>Comunicado</h1>
            <h2>CDPI Pass</h2>
          </div>
          <div class="content">
            <div class="message-box">
              ${messageInner}
            </div>
          </div>
          <div class="footer">
            <p>Atenciosamente,<br>Equipe CDPI Pass</p>
            ${EMAIL_CONTACT_FOOTER_HTML}
          </div>
        </div>
      </body>
      </html>
    `;
  const text = `
${courtesyMessageHtmlToPlainText(messageInner)}

Atenciosamente,
Equipe CDPI Pass

${EMAIL_CONTACT_LINE}
`.trim();
  return { subject, html, text };
}

type DraftInput = {
  event: CommunicateEvent;
  subject: string;
  body: string;
  recipientName: string;
};

/**
 * Substitutes variables: `messageBoxHtml` is what goes inside the e-mail shell,
 * `subject` is null when the template subject is empty (default applies).
 * `emailService.sendCommunicateEmail` wraps this in the shell, so preview and
 * send share the exact same pipeline.
 */
export function renderCommunicateMessage(input: DraftInput): {
  subject: string | null;
  messageBoxHtml: string;
} {
  const vars = buildCommunicateVariables(input.event, input.recipientName);
  const messageBoxHtml = renderTemplate(migrateTemplateContactInfo(input.body), vars.html);
  const subjectTrimmed = input.subject.trim();
  // A subject is a single header line: values may not break it.
  const subject = subjectTrimmed
    ? renderTemplate(migrateTemplateContactInfo(subjectTrimmed), vars.text)
        .replace(/[\r\n]+/g, " ")
        .trim()
    : null;
  return { subject, messageBoxHtml };
}

/** Full rendered e-mail (preview). */
export function renderCommunicateDraft(input: DraftInput): {
  subject: string;
  html: string;
  text: string;
} {
  const m = renderCommunicateMessage(input);
  return buildCommunicateEmail(m.messageBoxHtml, m.subject);
}
