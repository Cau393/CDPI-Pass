# Workers & Middleware

## Email worker (`server/workers/emailWorker.ts`)
Dedicated process (`server/run-email-worker.ts`, PM2 app `cdpi-pass-email-worker`).

- Cycle every **20s**, max **5 concurrent** jobs, guards against overlapping cycles.
- Processes:
  - `email_queue` rows (`pending` → send via SendGrid → `sent`/`failed`, attempts++).
  - `mass_send_jobs` (courtesy CSV mass sends): parses `csv_data`, creates courtesy links + queues emails.
  - `reminder_jobs`: finds unredeemed courtesy links (`reminderEligibility.ts`: filter + dedupe by email), renders template (`templateRenderer.ts` with `{nome} {evento} {data} {link}`), queues emails. `{link}` is the event-page entry from `courtesyEntryUrl` (`?cortesia=` or `?promo=`), the same URL as the email button.
  - `communicate_jobs` (the Comunicado, also the event reminder): recipients per `recipient_mode` (`participants | participants_and_unredeemed | unredeemed_only`). `participants` = every `paid` order (free, paid, courtesy, guest), addressed to the **ticket holder**: a courtesy order goes to `courtesy_attendees.email`, not to the account that redeemed it. See [[#Comunicado (event reminder)]].
- **Important**: the worker is a separate process. Changing worker code requires restarting `cdpi-pass-email-worker`, not just the server.

### Comunicado (event reminder)

One admin screen, `/admin/comunicado/envio-em-massa?evento=<id>` (opened from the event edit page, the events-list row icon, or the sidebar), holds edit + live preview + test e-mail + send. The Templates hub tab only links to it.
- **Variables** (`shared/communicateVariables.ts`): `{nome} {evento} {data} {horario} {local} {link_acesso}`. `{data}`/`{horario}` are America/Sao_Paulo. `{local}` = `publicEventLocationLabel` ("Online" or the address). `{link_acesso}` = meeting URL + password (online only).
- **Rendering** (`server/utils/communicateEmail.ts`): `buildCommunicateVariables` escapes every value for the body (html map) and keeps raw values for the subject (text map). `renderCommunicateMessage`/`renderCommunicateDraft` + `buildCommunicateEmail` are the one pipeline for preview, test-send and the worker, so the preview is the e-mail that goes out.
- **Guard** (`communicateSendError`): `{link_acesso}` is refused on a presencial event and for any audience other than `participants` (ADR-010: the meeting link only reaches confirmed holders). Checked by preview (warning), test-send and send (422), and again by the worker (job `failed`), because the worker reads the template at processing time.
- **Routes**: `POST …/communicate-preview` (renders the unsaved, sanitized draft with the admin's name; sends nothing) and `POST …/communicate-test-send` (only to the logged-in admin). Both admin-only, same limits as the template PATCH.
- `renderTemplate` substitutes in **one pass** with a replacer function: a value is never scanned again (a name or title containing `{link_acesso}` cannot pull in the meeting link), and `$&`/`$1` in a value stay literal. The rendered subject has line breaks collapsed; `{link_acesso}` links only `http(s)` URLs.

### Email templates stored in the database (not in code)

The courtesy, reminder, and communicate email **bodies** are NOT hardcoded in `emailService.ts` — they are HTML strings the admin types in a TipTap editor and save to the database:

| Table | Column | Used by |
|---|---|---|
| `events.courtesy_template` | `text` | courtesy invite + reminder emails |
| `events.courtesy_email_subject` | `text` | courtesy email subject line |
| `reminder_templates.body` | `text` | reminder emails |
| `reminder_templates.subject` | `text` | reminder subject line |
| `communicate_templates.body` | `text` | communicate/announcement emails |
| `communicate_templates.subject` | `text` | communicate subject line |

The code in `emailService.ts` only provides the **shell** (header, CTA, notice box, footer). The **message body** — including any "Informações Importantes" section with contact info — comes from these DB-stored templates via `renderTemplate()`.

**Consequence**: changing contact info in `shared/contact.ts` updates the code-generated footer, but does NOT update contact info the admin baked into the template body. To fix old contact info in stored templates:
1. **Runtime guard**: `migrateTemplateContactInfo()` (`server/utils/migrateTemplateContactInfo.ts`) runs on every template before `renderTemplate()`, replacing retired numbers/emails with canonical ones. This fixes emails on send.
2. **SQL migration**: `sql/update_contact_info_in_templates.sql` fixes templates at rest in the DB so the admin editor also shows correct info. Run this manually on Neon after deploying the code.

See [[60-Decisions/ADR-009-canonical-contact]].

Purchase/inscription confirmation e-mails (presencial ticket + QR, online meeting URL, optional `confirmation_email_html` inject) are **not** in this table. They are TypeScript templates plus an optional per-event TipTap field on the event form. Do not look for them in `/admin/templates`. See [[20-Backend/Event-Modality]].

### CSV encoding

CSV uploads from Brazilian Excel are often Windows-1252, not UTF-8. The mass-send route decodes with `decodeCsvBuffer()` (`server/utils/decodeCsvBuffer.ts`): UTF-8 if valid, otherwise Latin-1. Never `csvBuffer.toString("utf-8")` or names like Cauê become `Cau�`. See [[00-Overview/Lessons-Learned]].

## Middleware (`server/middleware/`)

### auth.ts
The only session check (ADR-017 Stage 1). `routes.ts` imports it; the print WebSocket uses `sessionUserFromToken`.
- `signSessionToken(user)`: `{ userId, pv }`, 7 days. `pv = passwordVersion(user.password)` = first 12 hex chars of `sha256(password hash)`.
- `sessionUserFromToken(token)`: the user, or null when the signature or expiry is bad, the token has a `type` claim (link tokens: `password-reset`, `email-verification`, later `order-access`), the user is gone, or `pv` no longer matches (password reset or changed). A token without `pv` (issued before deploy A) is accepted.
- `authenticateToken`: reads `Authorization: Bearer <jwt>`, attaches `req.user`. **401** on missing or invalid (it was 403 for a bad or expired token), so the client clears the stored token.
- `requireEmailVerification` was deleted by ADR-017 Stage 1 (it was a 403 `EMAIL_NOT_VERIFIED` gate, backlog #16).
- Admin checks are done **inside handlers** via `req.user.isAdmin` (no admin middleware).

### errorHandler.ts
Central error handler; `server/index.ts` also has a fallback JSON error handler (`{message}` with status).

## Related
- [[20-Backend/Services-Overview]]
- [[40-Database/Schema-Overview]] (queue tables)
