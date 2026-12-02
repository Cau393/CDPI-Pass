/**
 * Replaces dynamic variable tags in an HTML email template or plain-text subject.
 *
 * Supported tags (single curly braces, case-sensitive):
 *   {nome}    → recipient's full name
 *   {evento}  → event name
 *   {data}    → event date (e.g. DD/MM/YYYY as provided in variables)
 *   {link}    → courtesy link URL
 * The Comunicado adds {horario}, {local} and {link_acesso}
 * (see shared/communicateVariables.ts and server/utils/communicateEmail.ts).
 *
 * Tags not present in the variables object are left unchanged.
 */
export function renderTemplate(
  html: string,
  variables: Record<string, string>,
): string {
  // One pass over the template: a substituted value is never scanned again, so
  // a name or title containing `{link_acesso}` cannot pull in the meeting link.
  // The replacer function also keeps `$&`, `$1`, `$$`… in values literal.
  return html.replace(/\{([A-Za-z0-9_]+)\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(variables, key) ? variables[key] : match,
  );
}
