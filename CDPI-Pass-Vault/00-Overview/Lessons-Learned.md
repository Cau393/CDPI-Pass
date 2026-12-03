# Lessons Learned (running log)

One entry per mistake or wrong assumption that cost time. Each entry: date · symptom · root cause · prevention (rule or check). Newest first. When a prevention changes how code must be written, it also gets a one-line rule in `frontend/.claude/rules/*.md`.

## 2026-12-01 — online events never offered certificates: the rule was gated only on qr_code_used

- **Symptom:** registrants of online events never saw a certificate in "Meus certificados" and `POST /api/certificates/generate` answered 400 "não está elegível".
- **Root cause:** every certificate query required `orders.qr_code_used = true`, which only a door QR scan or an admin manual check-in sets. Online orders never get a QR code, so a rule gated only on `qr_code_used` silently excludes online events. The same condition was also copy-pasted in three queries.
- **Fix:** one helper, `certificateEligibleOrderOn`, used by the list count, the list rows and generate. An online event is eligible for any `paid` order from 00:00 America/Sao_Paulo of the day after `events.date` (`startOfBrazilDay`); presencial still needs check-in. (Superseded 2026-12-02: every event now opens at 21:30 BRT on its day, see `20-Backend/Certificates.md`.)
- **Prevention:** when a feature rule depends on an artifact one event modality never produces (QR code, check-in), list what the other modality has instead and test both. Keep a repeated eligibility condition in one helper. Test: `certificatesOnline.integration.test.ts`.

## 2026-11-04 — a stacked PR showed "conflicting" on GitHub while git merged it cleanly (deploy B, #30)

- **Symptom:** right after #27 merged, PR #30 (the guest stack) showed `CONFLICTING`/`DIRTY` and no CI ran. Locally, `git merge-tree` against the deploy branch was clean.
- **Root cause:** #27 merged with a merge commit, so the stack had two merge bases (`174b560` and #27's head `766d44f`). Git's recursive merge combines the bases and gives exactly the stack's tree. GitHub checks against one base, so Stage 1 lines that later stages edited, and the vault files the stack had already merged, show as conflicts. GitHub does not run `pull_request` workflows on a conflicting PR.
- **Prevention:** after the owner merges a lower PR of a stack, merge the deploy branch into the next stacked branch before opening (or re-checking) its PR. It is a no-op merge (same tree), and the merged commit becomes the single merge base. Check it with `git merge-base --all` (one line).

## 2026-11-04 — guest checkout: a bad CPF trapped the buyer on the payment screen (ADR-017 Stage 5 fix)

- **Symptom:** on staging, a logged-out buyer typed `123.456.789-00` in "Complete sua inscrição", reached "Finalizar Compra", and every submit answered 400 `invalid_buyer` "CPF inválido" (a toast for PIX, the card alert for card). The payment screen has no CPF field and no way back; only X, which drops everything. Signup with an e-mail that has guest tickets toasted the raw `409: {"code":"guest_account_claim",…}` as "Erro no cadastro".
- **Root cause:** the 4xx identity answers were mapped back to the identity dialog only for `identity_conflict` (and `identity_required`); `invalid_buyer` fell through to a toast. The dialog checked the CPF format but not its digits, which the server checks. The first hypothesis, the card-charge lock, was wrong: it is released for every JSON non-5xx answer. `RegisterPage` used `error.message` instead of `parseApiErrorMessage`.
- **Fix (`7099838`, `2717c24`, `14abdb6`):** `invalid_buyer` carries `field`; `PaymentModal` hands it to the page, which reopens the dialog prefilled with the message under that input, focused (or at the top when there is no field). The dialog checks the CPF with the server's `validateCpf`. "Voltar e editar dados" while nothing was charged or created. `RegisterPage` shows a claim notice.
- **Prevention:** every server 4xx that names an input typed on an earlier screen routes back to that screen, prefilled, with the field focused; validate on the client everything the server validates, with the same `shared/` helper. Test the error path of each step, not only the happy path. Rules added to `frontend.md`.

## 2026-11-04 — a deploy prerequisite was written without the doc quote
- **Symptom:** ADR-017 said "Asaas must enable the direct card API" for production, which would have blocked the card flow on a step that may not exist.
- **Root cause:** the prerequisite was written from memory, not from the provider's page. The Asaas docs (https://docs.asaas.com/docs/cobrancas-via-cartao-de-credito, checked 2026-11-03) require production enablement only for card tokenization, which the app does not use: "A tokenização está disponível para testes no Sandbox. Em produção, o recurso depende de habilitação na sua conta." Sending `creditCard` and `creditCardHolderInfo` directly needs no enablement.
- **Prevention:** for every external-account prerequisite, quote the exact sentence from the provider's docs, with the URL and the check date. No quote, no prerequisite.

## 2026-10-29 — inline card sandbox rehearsal (ADR-017 Stage 5): a test card that fails our Luhn check, a webhook that left the payment id NULL, and a sandbox that cannot reach risk or chargeback

- **Symptom:** (1) the Asaas sandbox README card `4444 4444 4444 4444` answered 400 `invalid_card` from our own form. (2) A card order paid by the webhook after an unknown outcome kept `asaas_payment_id` NULL in 2 of 3 runs. (3) Risk analysis, 3DS and chargeback never appeared. (4) The permission classifier refused a bulk cleanup of sandbox payments and customers.
- **Root cause:** (1) `4444…` is not Luhn-valid and the app validates the PAN before calling Asaas. (2) The 202 path (unknown outcome) has no id; the webhook matched the order by `externalReference`, paid it and never wrote the id, and the check-status reconcile was the only writer. (3) The sandbox confirms every value at once and has no refund/chargeback simulation beyond the documented refund call. (4) A wildcard delete over a shared sandbox account is indistinguishable from a destructive command.
- **Prevention:** (1) use `4539578763621486` for an approve and `5184019740373151` for a decline (rule in `testing.md`). (2) A webhook that matches by `externalReference` must also store the payment id, in the same claim UPDATE and only when NULL (`COALESCE`), never overwriting a stored id (rule in `security.md`). (3) Prove risk, 3DS and chargeback with the fake Asaas e2e and watch prod logs; do not claim the sandbox covered them. (4) Clean up with explicit id lists and an e-mail guard (`@example.invalid`); that went through. Asaas also refuses to delete confirmed/received/refunded payments, so a sandbox run leaves them behind.

## 2026-10-07 — foreigners got a 500 on "Criar conta"
- **Symptom:** a Paraguayan attendee (passport, `+595` phone) got `500 {"message":"Erro interno do servidor"}` on registration, right after ADR-014 shipped. Asaas and the `users_foreigner.sql` migration looked like suspects but were not involved.
- **Root cause:** `PhoneInputE164` sends E.164 digits without `+` (`595981123456`), but every server caller ran `normalizePhoneE164(phone, "BR")`, which parsed those digits as a *Brazilian national* number (`+55595…`), found it invalid and threw. The register route called it inline in `createUser({...})`, so the plain `Error` hit the generic 500. Brazilians never noticed because their digits start with `55`. Some foreign numbers were silently corrupted instead: US `12025550100` was stored as BR `5512025550100`. Every test fixture was Brazilian.
- **Prevention:** `normalizePhoneE164` reads digits-only input as E.164 and uses `defaultCountry` only for formatted input. Register maps a bad phone to 400 like the other callers. Identity/phone tests carry a non-BR fixture, and a route-level integration test registers a foreigner. Rules added to `testing.md` and `error-handling.md`.

## 2026-09-03 — old contact info survived in emails after code fix
- **Symptom:** footer was updated but "Informações Importantes" in the email body still showed `99860-6833`.
- **Root cause:** courtesy, reminder, and communicate email bodies are stored in the database (`events.courtesy_template`, `reminder_templates.body`, `communicate_templates.body`). The admin typed old contact info into the TipTap editor and saved it. Changing `shared/contact.ts` only fixed the code-generated footer — the DB body was untouched.
- **Prevention:** `migrateTemplateContactInfo()` runs on every template before `renderTemplate()` as a runtime guard. SQL migration `sql/update_contact_info_in_templates.sql` fixes templates at rest. When contact info changes, grep the DB template columns too, not just code.

## 2026-09-02 — courtesy e-mail showed "Cau�" while the rest of the Portuguese was fine
- **Symptom:** `{nome}` rendered as `Cau�` (U+FFFD) in a courtesy mass e-mail; template copy (`satisfação`, `Farmácia`) was correct.
- **Root cause:** Excel in Brazil saves CSV as Windows-1252. The mass-send route decoded the upload with `buffer.toString("utf-8")`, which replaces the Latin-1 byte for `ê` with �. The template itself is typed in the browser (real UTF-8).
- **Prevention:** always decode CSV uploads with `decodeCsvBuffer` (UTF-8 if valid, otherwise Latin-1). Never `csvBuffer.toString("utf-8")` on an Excel export.

## 2026-09-02 — a reported bug was already fixed in production
- **Symptom:** the home-page cover crop was on the bug list, but production already rendered it correctly; the reporter's screenshot was taken minutes before that morning's deploy.
- **Root cause:** bug reports carry photos, not timestamps, and this branch auto-deploys, so "reported" and "current" can differ by minutes.
- **Prevention:** before planning any UI fix, open production and read the computed style ([[70-Operations/Verifying-UI-Fixes]]). It removed a whole phase of work here.

## 2026-09-02 — "Baixar" buttons did nothing on phones
- **Symptom:** QR download and certificate buttons silent on mobile; the reports themselves arrived through WhatsApp (in-app browser).
- **Root cause:** a detached data-URL anchor and `window.open` — both no-ops in in-app browsers and in iOS Safari with pop-ups blocked. The same defect was also sitting on the boleto button in `PaymentModal`, where it blocked a payment.
- **Prevention:** ADR-008; rule in `frontend.md`; when one instance of a browser-API bug is found, grep for every other call of that API before closing the task.

## 2026-09-02 — ProfilePage test hung forever
- **Symptom:** `vitest run ProfilePage.test.tsx` never finished (killed at 2 min).
- **Root cause:** the `useAuth` mock returned a fresh object literal on every call; `ProfilePage` runs `profileForm.reset(currentUser)` in a `useEffect` keyed on `[currentUser]`, so each render produced a new identity and re-triggered the effect.
- **Prevention:** module-mock return values that feed a `useEffect` dependency must be hoisted to a module-level constant so their identity is stable across renders.

## 2026-09-02 — profile tabs overlapped on phones
- **Symptom:** four tab labels drawn on top of each other at 390px.
- **Root cause:** `TabsList grid-cols-4` + shadcn `TabsTrigger whitespace-nowrap`, no mobile breakpoint. Measured at a 358px card: "Informações Pessoais" needed 117px inside an 88px cell.
- **Prevention:** any `TabsList` with more than three labelled tabs needs a `<sm` layout (2-column grid or scroll), a 44px touch target, and a jsdom class test; rule in `frontend.md`.

## 2026-09-02 — three different support numbers hard-coded
- **Symptom:** e-mails showed two old numbers, the site a third.
- **Root cause:** copy duplicated in five places, no shared constant.
- **Prevention:** customer-facing contact data only via `shared/contact.ts`; rule in `code-quality.md`.

## 2026-09-02 — free/courtesy tickets said "pagamento confirmado"
- **Symptom:** free-event and courtesy attendees received a payment confirmation for something they never paid.
- **Root cause:** one inline template for three flows; no field distinguished them.
- **Prevention:** transactional e-mail bodies live in `server/utils/*Template.ts` with unit tests; flow-specific copy is selected by an explicit **required** field (`confirmationKind`) so `tsc` flags every caller when a new flow appears.

## 2026-09-02 — editor blank lines missing on the public event page
- **Symptom:** admin sees blank lines in the description editor; `/event/:id` shows none.
- **Root cause:** a trailing `<br>` inside `<p>` renders as nothing in browsers but ProseMirror shows it; the display component only handled empty `<p></p>`. Existing `[&_br]:block [&_br]:mb-[0.65em]` styling did not help, because a trailing `<br>` still collapses.
- **Prevention:** description HTML always goes through `prepareDescriptionHtmlForDisplay`; when the editor and the page disagree, diff the stored HTML against what ProseMirror renders (`ProseMirror-trailingBreak`) and measure the real gap in a browser before touching CSS.

## 2026-09-02 — event poster cropped on `/event/:id`
- **Symptom:** sponsor row cut at desktop, sides cut on phones.
- **Root cause:** fixed-height frame (`h-64 md:h-96`) + `object-cover`; ADR-007 fixed the home card only, and its "detail page unchanged" line was read as a decision rather than a scope note.
- **Prevention:** uploaded artwork is never cropped: any event poster goes through `EventCoverImage` in an `aspect-video` frame. Rule added to `frontend/.claude/rules/frontend.md`.

## 2026-09-02 — `.claude/rules` is gitignored, vault is only untracked
- **Symptom:** `git add frontend/.claude/rules/documentation.md` refused: "paths are ignored by one of your .gitignore files".
- **Root cause:** `frontend/.gitignore:3` ignores `.claude/`. The rules are local-only, so they never reach CI, teammates or a fresh clone. `CDPI-Pass-Vault/` is *not* ignored, merely untracked, so it can be committed if we choose to.
- **Prevention:** do not plan commits for `frontend/.claude/**`; write rules there for the local agent and put anything a teammate needs into the vault instead. Check `git check-ignore -v <path>` before planning a docs commit.

## 2026-09-02 — push to `hotfix-frontend-update` deploys to production
- **Symptom:** the deploy note described a manual Docker flow; the CI workflow actually deploys on push to `hotfix-frontend-update`.
- **Root cause:** `Deployment.md` was never updated after `da67741 CI: deploy via git+PM2`.
- **Prevention:** infra/CI change → update `50-Infrastructure/Deployment.md` in the same commit (rule already in `documentation.md`; now also listed here).

## 2026-10-07 — `drizzle-kit push` "had bugs" and wanted to TRUNCATE users
- **Symptom:** pushing schema changes to Neon with Drizzle did not work; the push prompt offered 74 statements, including `TRUNCATE users CASCADE` and `TRUNCATE orders CASCADE`.
- **Root cause:** years of hand-written `sql/` files created checks, indexes, FK names, types and NOT NULLs that `shared/schema.ts` never declared. Push treats the schema as truth, so it tried to undo all of it. drizzle-kit 0.30 also turns any type change on a non-empty table into `TRUNCATE ... CASCADE`, and it misreads empty-array defaults (patched). Forbidding push hid the drift instead of fixing it.
- **Prevention:** `schema.ts` declares every DB object; `pnpm db:diff` must be 0 before and after a change; backfills and type changes go in a transactional `sql/` file applied before the push. See [[60-Decisions/ADR-015-drizzle-kit-push]] and `frontend/.claude/rules/database.md`.

## 2026-10-08 — "Área de interesse" was enforced on three routes but sent by one client
- **Symptom:** found during the ADR-016 analysis; no user hit it (prod had 0 events with interest areas). `resolveOrderInterestArea` rejects `POST /api/orders` and `POST /api/courtesy/redeem` with 400 "Selecione uma área de interesse" when the event has labels, but only `useFreeSubscribe` sends `interestArea`. `PaymentModal` and `CourtesyRedeemPage` never do, so paid checkout and courtesy redeem would fail on such an event.
- **Root cause:** the server gate was added to all three inscription routes, while client wiring and tests covered only the free-subscribe path.
- **Prevention:** a new inscription gate ships with a client caller **and** a test for each of the three entry points (`PaymentModal` → `/api/orders`, `useFreeSubscribe` → `/subscribe`, `CourtesyRedeemPage` → `/courtesy/redeem`). Phase 3 of [[70-Operations/Plan-Event-Registration-Forms]] replaces the gate and wires all three.

## 2026-10-08 — drizzle-kit push silently ignores a changed CHECK expression
- **Symptom:** while rehearsing ADR-016 Phase 2 locally, `pnpm db:diff` listed the new columns and DROP NOT NULLs but none of the three loosened `*_identity_document_chk` constraints; after the push it reported 0 statements while the database still had the strict checks.
- **Root cause:** drizzle-kit 0.30 push matches CHECK constraints by name only. The runbook assumed it would "drop and re-add".
- **Prevention:** a changed CHECK ships as a `sql/` drop + add applied before the push; verify with `pg_get_constraintdef` against a DB freshly pushed from `schema.ts`. Rule in `frontend/.claude/rules/database.md`.

## 2026-10-08 — a PATCH that treats a missing list as "empty" makes every caller resend it
- **Symptom:** found while replacing "Área de interesse" with the ADR-016 form. `PATCH /api/admin/events/:id` read a missing `interest_areas` as `[]`, so the "Encerrar vendas" toggle had to resend the whole list, or it would silently wipe the event's labels.
- **Root cause:** "missing" and "cleared" were the same input for a collection field.
- **Prevention:** on PATCH, a missing collection field means **unchanged**; clearing is an explicit empty value. `registration_form` follows this, and removing a question archives it instead of deleting it, so answers keep their export column. Integration test: "leaves the form alone when an admin edit does not send it".

## 2026-10-08 — prod schema applied on an earlier "go", minutes before a "staging only" message
- **Symptom:** the ADR-016 Phase 2 schema was applied to the Neon production branch after the owner wrote "you can do it"; minutes later they asked to change only staging until everything is clear. The change was additive and today's prod code passed its 22 integration tests on it, so it was kept, with a backup branch (`backup-pre-adr016-phase2-2026-10-08`).
- **Root cause:** a prod write was treated as still approved after the owner's scope had narrowed.
- **Prevention:** right before any prod DB write, re-confirm in the same turn; prove compatibility first by running the prod commit's integration suite against the new schema on a local DB; take a Neon backup branch.

## 2026-10-08 — the profile form sent the whole stored user back, so a nullable column broke "Salvar"
- **Symptom:** found by a red test while building ADR-016 Phase 4: an account from the four-field signup (no address, no birth date) clicking **Salvar Alterações** got 400, because ProfilePage submitted the full `/api/auth/me` object and `PUT /api/profile` rejects `address: null` / `birthDate: null`.
- **Root cause:** the form's values were the raw user row, so making a column nullable silently changed what the client sends.
- **Prevention:** forms send an explicit payload of the fields they edit (`profileUpdatePayload`), leaving empty optional fields out; when a column becomes nullable, grep its client readers and writers in the same PR.

## 2026-10-08 — Keyboard users lost "+55" in the phone field
- **Symptom:** since PR #2, tabbing into *Telefone* on `/register` and typing `11987654321` showed `+1 1 987 654 321` and `POST /api/auth/register` returned 400 "Telefone inválido". Clicking into the field worked. Typing `+595981123456` after a click gave `+55 595981123456` (400). Some Brazilian numbers turned silently into valid foreign ones (`51…` Peru, `33…` France).
- **Root cause:** `PhoneInputE164` (react-phone-number-input, `international` + `defaultCountry="BR"`, editable calling code) pre-fills `+55`. Keyboard focus selects the whole value, so the first digit replaced `+55` and became the calling code. A `+` typed after `+55` was dropped by the parser. Every test clicked into the field; none used Tab.
- **Prevention:** the component moves the caret to the end on focus, keeps the calling code when a digit is typed over a selection that includes the `+`, and lets a typed or pasted `+…` replace a lone calling code. `normalizePhoneE164` reads digits that are no valid E.164 number as Brazilian (never overriding a valid E.164 reading). Component tests cover the Tab path, select-and-retype and the `+595` typed/pasted paths; the fix PR records a Chromium run where both the Tab and the `+595` paths get 201. Trade-off of the server fallback: a foreign number that libphonenumber rejects but that also reads as a valid BR number is stored as +55 instead of returning 400.

## 2026-10-08 — Foreign card checkout failed with a generic 500, and local dev charged production Asaas
- **Symptom:** on 2026-10-06 a foreign buyer's card checkout returned 500 "Erro ao processar pagamento". The log held the raw Asaas body: 400 "Sua conta não tem permissão para gerar pagadores estrangeiros…" + "O CPF/CNPJ informado é inválido.".
- **Root cause:** `asaasService` hardcoded `https://api.asaas.com/v3` and ignored `ASAAS_API_URL`, so local dev with a production key hit production. Every Asaas error became `Error("…" + JSON.stringify(body))`, logged raw, and the route answered 500 for all of them. The vault described the URL as configurable, so nobody looked.
- **Prevention:** external-service base URLs come from env with a production default and a unit test. Asaas HTTP errors throw `AsaasApiError` (status + codes only), and `checkoutPaymentErrorResponse` maps them (503 foreign payers not enabled, 502 other Asaas errors). The client toast uses `parseApiErrorMessage`, never `error.message`.

## 2026-10-09 — a dedupe keyed on the account blocked people a sponsor had invited
- **Symptom:** found by the pre-merge refuter on the combined ADR-016 branch, reproduced against a local server: an account that redeemed a courtesy for a teammate could no longer subscribe itself (409), and a 5-ticket online courtesy link accepted only one attendee per account (400). Prod code was not affected.
- **Root cause:** ADR-016 added the account id to the "already registered" check because 4-field accounts may have no document, but courtesy orders belong to the redeeming account, not the attendee.
- **Prevention:** an inscription dedupe matches the person who attends: own inscriptions by account (`courtesy_attendee_id IS NULL`), courtesies by the attendee's document or e-mail. Integration tests cover sponsor → teammates and sponsor → self.

## 2026-10-09 — attaching required questions after launch breaks tabs on the old bundle
- **Symptom (caught at design time):** adding required `legacy-*` questions to live events makes any browser tab still running the pre-deploy bundle send `POST /api/orders` / `/subscribe` without `answers`, which would 400 for every old-bundle buyer.
- **Root cause:** the answers gate (`resolveRegistrationAnswers`) trusts only `body.answers`, and a form definition change on the server is visible to clients that cannot render it.
- **Prevention:** when a required question can be derived from data the server already has (here the account profile), the route fills the missing answer before validation (`withLegacyProfileAnswers`); the same question on the courtesy route uses the attendee, never `req.user`, because the redeeming account may be someone else. Integration tests run the old-bundle request (no `answers`) for free, paid (card and PIX) and both courtesy modalities, with a foreigner case.


## 2026-10-09 — a user response leaked a pending verification code, and a courtesy link leaked the meeting password
- **Symptom:** ADR-016 refuter S1/S2, reproduced with integration tests: `GET /api/auth/me`, `PUT /api/profile` and `PUT /api/profile/identity` returned `emailVerificationCode` and its expiry; `GET /api/courtesy-links/:code` (no login) returned `meetingUrl` and `meetingPassword`.
- **Root cause:** each route hand-stripped one field (`const { password, ...rest } = user`) or returned the raw event row, so every column added later leaked by default.
- **Prevention:** one sanitizer per entity, used by every route that returns it (`toPublicUser`, `toPublicEvent`); tests assert the secret keys are absent.

## 2026-10-09 — check-then-insert let eight concurrent subscribes create five orders
- **Symptom:** N parallel `POST /api/events/:id/subscribe` of one account (double click, two tabs) created several paid orders for the same event.
- **Root cause:** `isAlreadyRegisteredForEvent` ran, then `createOrder`, as two statements with no lock. A unique index is not an option: prod already has 7 (user, event) groups with several legitimate paid orders.
- **Prevention:** the check and the insert share one transaction holding `FOR UPDATE` on the event row (`createFreeSubscription`), like the courtesy claim. Integration test fires 8 concurrent requests for a Brazilian and a +595 account and expects exactly one order. Still open: `/courtesy/redeem` checks before its claim transaction.

## 2026-10-09 — flaky tests: one real race, the rest CPU starvation of the first, heaviest test
- **Symptom:** `EventDetailsPage.test.tsx` "switches an override-price code…" failed ~1 run in 5; `NpsCertificateModal.test.tsx` and the first test of `AdminEditEventPage.test.tsx` failed (`Test timed out in 5000ms`, `Unable to find a label`) only when the whole suite ran with competing CPU load.
- **Root cause:** (1) the override-price test asserted `Promoção aplicada` with `getByText` right after `Comprar Ingresso` appeared, but that text needs a second request (the promo lookup) issued after the cortesia lookup answered; it only passed when the mock answered fast enough. Reproduced deterministically by delaying that second response. (2) The NPS/admin tests are the heaviest interactions (Radix Select via `userEvent`, role-with-name queries over a large form) and run first in their file, so the cold render and the macrotask yield per user action exceed the default 5 s / 1 s budgets when workers compete for CPU; the per-test work was ~290 ms alone and 3 to 5 s under load.
- **Prevention:** assert anything that depends on a later request with `findBy*`, and pin the order by delaying that mock; interaction-heavy tests use `userEvent.setup({ delay: null })` and cheap queries. No retries and no longer timeouts were added.

## 2026-10-09 — a phone backfill that normalised by length would corrupt foreign numbers
- **Symptom:** found by the round-2 refuter: re-running `sql/phone_e164_backfill.sql` turns the valid foreign numbers `12025550123` (US) and `34612345678` (ES) into `5512025550123` / `5534612345678`, and its sanity gate (10-15 digits) still passes.
- **Root cause:** step 2 treats every 10-11 digit string as a Brazilian domestic number, true when all phones were "(11) 98765-4321" but false once foreign E.164 numbers are stored as digits (ADR-016 signup).
- **Prevention:** the historical script only got a DO NOT RE-RUN header; `sql/phone_parenthesized_br_fix.sql` is scoped to the rows it reformats (`^\(`) and its integration test asserts foreign numbers stay unchanged and a re-run is a no-op.

## 2026-10-09 — foreign card checkout sent the passport as `cpfCnpj`, and Asaas refused the customer
- **Symptom:** found by the first check against the real Asaas **sandbox** (owner's `ASAAS_API_KEY_SANDBOX`). `POST /api/orders` by card for a foreign account answered 502 "Não foi possível gerar a cobrança agora", because Asaas rejected `POST /customers` with 400 `invalid_object` "O CPF/CNPJ informado é inválido."
- **Root cause:** `createForeignCardPayment` put the passport in `cpfCnpj`. Asaas validates that field as a Brazilian document even with `foreignCustomer: true`. The unit and integration tests mocked Asaas, so they never saw the refusal, and one test even asserted the passport was sent.
- **Fix:** the foreign customer is created with `foreignCustomer: true` and `externalReference` (our user id) only. The passport stays on our order (`orders.foreign_document`). Sandbox proof: the same payload without `cpfCnpj` → 200 and a `CREDIT_CARD` charge with a `sandbox.asaas.com` invoice URL. App flow: card order for a +595 account → 201.
- **Prevention:** when payment code changes, run one check against the Asaas sandbox. The local fake only proves our side of the contract.


## 2026-10-09 — card bought through a payment link: the webhook could miss the order, then count it twice
- **Symptom:** found while testing the webhook on the Asaas sandbox (ngrok → `POST /api/webhooks/asaas`). PIX and boleto finalized because their payment carries our order id in `externalReference`. The card checkout uses a **payment link**, and the order stores the link id. A link purchase is a new `pay_…` per installment whose `paymentLink` is that link id, and the docs never say that the link's `externalReference` is copied. The handler only tried `externalReference`, then `payment.id`, so the order could stay `pending` forever.
- **Root cause, part 2 (reviewer):** once the link id matched, every installment resolved to the same order. `finalizeOrderPaidLikeWebhook` read a snapshot and then updated unconditionally, so two deliveries, or a delivery plus the check-status poll, both saw `pending` and counted two seats and two tickets. A test with two finalizers holding the same snapshot reproduced it deterministically; a parallel-HTTP test did not.
- **Fix:** paid events resolve `externalReference` → `payment.id` → `paymentLink` (`findOrderForPaidAsaasPayment`). Cancel events still match only the payment id the order holds. `storage.markPendingOrderPaid` flips `pending → paid` in one `UPDATE … WHERE status='pending' RETURNING`; only the caller that claims the row sends the ticket, increments and forwards.
- **Follow-up (owner's card test, same day):** Asaas *does* copy the link's `externalReference` onto each installment payment, so the fallback is a safety net. The atomic claim is what kept the 3 simultaneous installment confirmations to one seat and one e-mail.
- **Prevention:** before any side effect, claim a state change with a conditional UPDATE. Prove races with a deterministic stale-snapshot test, not with timing. Sandbox tips: `POST /v3/sandbox/payment/{id}/confirm` / `/overdue` simulate PIX and boleto. The card checkout pages are behind reCAPTCHA, so cards need a human. Asaas counts only HTTP 200 as delivered.

## 2026-10-09 — duplicate payments were never refunded: the "refund" was a DELETE
- **Symptom:** found while mapping hardening batch 1. `handleDuplicatePaidInscription` called `asaasService.cancelPayment`, which sends `DELETE /payments/{id}` (or `/paymentLinks/{id}`). Asaas deletes only unpaid charges, so a received duplicate kept the money; the error went to a log nobody read. The same snapshot-then-write pattern let two orders of one CPF both become paid, and a throw after `markPendingOrderPaid` left a paid order with no seat and no ticket (the redelivery saw `already_paid`).
- **Fix (PR #15):** `storage.claimPaidOrder` does the duplicate check, the conditional status flip, the seat and the courtesy usage in one transaction that locks the event row. Refunds go through `asaasService.refundReceivedPayment` on the **received** payment id: card plans use `/installments/{id}/refund`, boleto uses `/bankSlip/refund` (the buyer fills Asaas's `requestUrl`, which we e-mail), PIX uses `/payments/{id}/refund`. The e-mail goes out only when Asaas accepts the refund, since a second refund is refused.
- **Prevention:** "cancel" and "refund" are different Asaas calls. Every money path needs a test that asserts the exact Asaas request (method + path). The integration suite records them by stubbing `makeRequest`.

## 2026-10-12 — the Asaas stub agreed with our code, the real sandbox did not
- **Symptom:** the first real sandbox run of PR #15 found three things the stubbed tests had passed. A boleto refund always failed with "cliente não possui um celular válido": we create customers with `phone` only, and Asaas accepts only a national `mobilePhone` (`11…`; it stores `5511…` but rejects it). A refund awaiting authorization (`AWAITING_CRITICAL_ACTION_AUTHORIZATION`, on in prod too) keeps the payment `RECEIVED`, so a redelivery logged `REFUND_FAILED` and invited a manual second refund. And the same card payment link could be bought twice; Asaas refuses to `DELETE` a link that has charges.
- **Fix (PR #15, a626294):** the boleto refund sets the buyer's national phone first (`brazilianNationalPhone`); `isRefunded` also reads `refunds[]`; the paid claim switches the card link off (`PUT /paymentLinks/{id} {active:false}`, installments untouched). The integration stub now models the sandbox behaviour.
- **Prevention:** a stub encodes our assumptions about the provider, so it cannot catch a wrong one. Every new Asaas call gets one real sandbox run before merge, and the stub is updated to what the sandbox actually answered. Sandbox card checkouts are paid by Playwright (`sandbox-check/card-pay.mjs`), not by a human.

## 2026-10-13 — deploy day: the agent cannot merge, the deploy skips the e-mail worker, ECR rate-limits too
- **Symptom:** deploying batch 1 (PR #15) hit three things the plan had not written down. Claude Code's auto-mode classifier refused `gh pr merge` ("Merge Without Review"), so the owner ran the merge. The deploy restarted `cdpi-pass` but left `cdpi-pass-email-worker` on its 2-day-old process. And CI's first pull from `public.ecr.aws` (E3) also got `toomanyrequests: Rate exceeded`; the runner's automatic retry succeeded.
- **Fix:** none needed for batch 1. The refund e-mail is sent by the web process, and the only change in the worker's import graph was an `export` keyword. The merge command is now handed to the owner in the prompt, ready to paste with `!`.
- **Prevention:** a deploy prompt states that the owner runs `gh pr ready` + `gh pr merge` themselves and stays at the keyboard. Any change under `server/workers/`, `emailService.ts`, `storage.ts` or the templates the worker renders needs `pm2 restart cdpi-pass-email-worker` until `deploy.yml` restarts it (proposed in hardening batch 2). ECR public is not immune to rate limits; a red "Initialize containers" step is a rerun, not a code failure.

## 2026-10-13 — hardening batch 2: integration files share one database
- **Symptom:** three failures came from the shared integration database, not from the code under test.
  - On the BRT dev machine, a freshly written verification code read as expired.
  - The batch-2 users hit `users_cpf_unique` only when the whole suite ran.
  - The merge of PR #17 failed in CI with `deadlock detected` (40P01) in `registrationFormsSchema.integration.test.ts:193`, a test from ADR-016, so the deploy was skipped. The rerun of run `38429128533` passed.
- **Root cause:**
  - **Timestamps:** the fixture passed a JS `Date` to raw `pg`. node-postgres sends it in the machine's zone, a `timestamp without time zone` column keeps that wall time, and Drizzle reads it back as UTC: 3 h off in BRT. CI runs in UTC and never sees it.
  - **CPF prefix:** test files run in parallel on one database, and `888.` was already used by `eventOnlineAccess`.
  - **Deadlock:** the ADR-016 test ran `ALTER TABLE` on `users`, `courtesy_attendees` and `orders` inside one transaction. It held `ACCESS EXCLUSIVE` on `users` while another file's transaction held a share lock on `courtesy_attendees` and waited for `users`. Batch 2's concurrent courtesy redeems made that overlap more likely.
- **Fix:**
  - Fixtures write `date.toISOString()`.
  - Batch 2 uses CPF prefix `777.`.
  - The DDL test now runs on empty `CREATE TEMP TABLE … (LIKE public.… INCLUDING CONSTRAINTS)` copies (docs PR after #17). The new test "takes no ACCESS EXCLUSIVE lock on the tables the other suites use" found 3 such locks with the old approach and 0 now. The full suite passed twice, 129 passed / 4 skipped.
- **Prevention:** rules in `testing.md`: ISO strings for raw `pg` timestamps, one CPF prefix per file (999, 888, 111, 123, 222 and 777 are taken), and no DDL on shared tables. `deployment.md`: rerunning a red job ships the deploy, and the flaky test is fixed in the next PR. The CI rerun broke the "never retry to make it pass" rule once, to get the launch-day deploy out, and this fix pays that back.

## 2026-10-13 — hardening batch 2: tests that pass for the wrong reason, and a gate on existing accounts
- **Symptom:**
  - The C5 concurrent-redeem test passed in a full-file run on unfixed code.
  - Deleting the Make.com post broke an e2e test, even though nothing was wrong.
  - At deploy time, the verified-e-mail gate (#16) would have stopped 35 existing accounts at checkout on launch day.
- **Root cause:**
  - **Race test:** it only fails when the requests overlap, and in the full run the timing hid it. Run alone, it failed 10/10.
  - **e2e test:** `network-guard.spec.ts` asserted that the guard *blocked* the outbound call. With the call gone there was nothing to block, so it failed.
  - **The gate:** the PR counted the affected accounts but left what to do with them to deploy time.
- **Fix:**
  - C5 was proven by running the test alone in a loop: 0/10 before the change, 10/10 after.
  - The e2e test now asserts "a paid finalize makes no outbound call", after a later log marker.
  - The owner grandfathered the 35 accounts before the merge, with the same write that `verify-code` makes. Afterwards, 0 of 816 users were unverified.
- **Prevention:** rules in `testing.md` (race tests in a solo loop, rewrite guard tests when a call is removed) and `deployment.md` (a new gate on existing accounts ships with a decision for the rows it blocks).

## 2026-10-13 — pre-freeze deps: pnpm policies apply to frozen installs, and printing is off by default

- **pnpm policies:** pnpm 11 re-checks every lockfile entry against `minimumReleaseAge` and `trustPolicy` on every install, `--frozen-lockfile` included, so CI and the EC2 deploy run it too ("Lockfile passes supply-chain policies (993 entries)" is in the deploy log). The first attempt (7-day age, no trust cutoff) rejected 8 entries already in the lockfile: 3 playwright releases 6 days old, and 5 legitimate old-major maintenance releases that trip `no-downgrade`. Merged as is, it would have failed Run Tests and blocked every deploy.
  - **Fix:** 3-day age, plus `trustPolicyIgnoreAfter: 43200` (30 days).
  - **Prevention:** after any change to `pnpm-workspace.yaml` policies, run `pnpm install --frozen-lockfile` locally and see "Lockfile passes" before pushing.
- **A range blocks the patched version:** `qs` 6.16.0 is outside express 4.22.2's `~6.15.1`. Bumping express alone still left body-parser 1.20.6 on `qs` 6.15.3, which is the copy that parses request bodies. Check every parent in `pnpm why` after a bump, not just the first one.
- **Printing is off per event:** without an `event_print_settings` row, a check-in queues no label. Prod had never queued a print job as of 2026-10-13. See [[20-Backend/Print-Coordinator]]. Check the toggle before every in-person event.

## 2026-10-15 — print dry run: Windows driver, wrapped names, idle WebSocket

- **Windows:** "Não foi possível conectar" after picking the Zebra = WebUSB `open()` denied by the Windows printer driver. Fixed on the PC with Zadig → WinUSB, no code change. See [[20-Backend/Print-Coordinator]].
- **Name over company:** both flows used the same template; a long "First Last" wrapped to a second line that the company layout did not reserve. The manual test only looked right because its name was short. Fix: one-line fitted fonts, company placed under the real name height, company upper-cased.
- **WebSocket dropped after ~30–60 s idle** and never came back: no heartbeat, no reconnect. Fix: server ping every 20 s + client reconnect with backoff.
- **Prevention:** test label layout with the longest realistic names (render the ZPL), not one short sample; every long-lived WebSocket needs a heartbeat under the proxy idle timeout and a client reconnect loop.

## 2026-10-21 — manual print as typed, "Nome com Dr./Dra."

- **Request:** the owner wanted manual labels printed exactly as typed, and Dr./Dra. + first + second name from the manual form. Automatic queue and reprint stay first + last.
- **Layout rule:** once a field can wrap, every Y position must use its real height (`fieldHeight`), never `dots`. Otherwise a 2-line name overprints the company, which was the 2026-10-15 bug. The manual name now wraps only when one line would print under 50 dots. Checked with labelary renders of 40–66 char fake names.
- **"Second name" in pt-BR** skips connectors (de, da, do, dos, das, e): "Ana de Souza" prints as "Ana Souza", not "Ana de".

## 2026-10-21 — Security Scans red on a merge that changed no dependency

- **Symptom:** the PR #23 merge run (`39652913452`) had green tests and a green deploy, but Security Scans failed at "Dependencies and IaC (trivy)". #23 only touched print code.
- **Root cause:** the scanner database refreshes daily. Two new follow-redirects advisories (CVE-2026-111755/111756, published 2026-10-20) matched the unchanged lockfile, so every push and PR stays red until the dependency is fixed, whatever it contains. See [[70-Operations/Security-Backlog#27. `follow-redirects` 1.16.0: credential headers on cross-origin redirects (CVE-2026-111755, CVE-2026-111756, HIGH)|backlog #27]].
- **Prevention:** before blaming the PR, read trivy's table (package, CVE, fixed version) and check whether the lockfile changed. Reproduce locally with the pinned scanner versions from `deploy.yml`, verified by SHA256; the osv-scanner and `pnpm audit` cross-checks only reach the step summary. To prove "no outbound call" in a test, spy on `fetch` plus `node:http`/`node:https` `request` and `get`, not on one HTTP library's mock.

## 2026-10-21 — a committed build served stale pages during every deploy

- **Symptom:** found while removing the unused `axios` dependency: `frontend/dist` was tracked and was a build from 2026-05-20.
- **Root cause:** the deploy ran `git checkout -- frontend/dist` before building, to stop the pull from conflicting with the previous build. That put the stale May `index.html` and assets back on disk, so the box served them for the whole build, and a failed build left them there for a later pm2 restart. The build itself (vite `emptyOutDir`, tsup `clean`) wiped them every time, which hid the problem.
- **Fix:** untrack `frontend/dist` and ignore it. Because the transition deploy still sees it tracked and modified, the deploy keeps a tolerant `git checkout -- frontend/dist` for that one run and copies the rollback snapshot back after the pull. Proven with a local bare-origin simulation, old script vs new.
- **Prevention:** never commit build output; a deploy step that "restores" a path to make a pull work must be checked for what it leaves on disk during the build. Test a git-state migration on a throwaway clone with the real script lines, including the second run. Put new ignore rules in the tracked root `.gitignore`: it ignores the name `.gitignore`, so a new `frontend/.gitignore` would need `git add -f` and would silently overwrite the owner's local, ignored `frontend/.gitignore` on pull.

## 2026-10-28 — signup without a code (ADR-017 Stage 1): a reset link worked as a session, and Docker's clock is 20 ms ahead

- **Symptom 1:** the new red test "a reset or e-mail link token used as a Bearer session is 401" got **200** from `GET /api/auth/me` on prod code. A password-reset token (`{ userId, type: "password-reset" }`, 30 min) opened a full session.
- **Root cause 1:** every JWT is signed with the one `JWT_SECRET`, and the two copies of `authenticateToken` (`routes.ts` and `middleware/auth.ts`) checked only the signature and `userId`, never the `type` claim. The print WebSocket had a third hand-rolled `jwt.verify`.
- **Fix 1:** one session check, `sessionUserFromToken` in `middleware/auth.ts`, used by `authenticateToken` and the print WebSocket. It rejects any `type` claim and a stale `pv` (password version), so a reset ends older sessions. Removing the e-mail code relies on this: whoever signs up with someone else's e-mail loses the session when the owner resets the password.
- **Symptom 2:** `refuterItems` "still saves a form whose question order changed" failed locally on the Docker Postgres (`expected …831 to be greater than …845`), also on untouched prod code.
- **Root cause 2:** the colima VM clock runs about 20 ms ahead of the host. The test compares a DB-default `updated_at` (container clock) with one written by JS (host clock). In CI, the service container shares the host clock.
- **Prevention:** a non-session JWT always carries a `type` claim, and a Bearer is checked only through `sessionUserFromToken`. Any route that changes `users.password` returns a fresh `signSessionToken` to the caller. For a green local integration run, use a host Postgres 17 (Homebrew `initdb -U postgres --auth=trust`, `pg_ctl -o "-p 55434 -c listen_addresses=localhost"`, the cluster the e2e harness expects), then `VERIFY_DATABASE_URL=postgresql://postgres@localhost:55434/cdpi`, or measure the skew first. The Stage 1 run: Docker 143/144, host 144/144. Rules added to `security.md` and `testing.md`.

## 2026-10-28 — guest checkout client (ADR-017 Stage 4): component state is not a payment lock

- **Symptom:** the whole-branch review found that after an unknown card outcome (202, non-JSON 504, network failure) the "do not pay again" lock lifted when the buyer closed and reopened the modal or the page remounted it, so a second real charge was one click away. Five other smaller findings came with it (X button gave no feedback while the 90 s card call ran, tabs switchable in flight, free guest success lost the WhatsApp group link, an e2e assertion that printed a reset token on failure).
- **Root cause:** the lock lived in `PaymentModal` state, and the modal unmounts on close. Component state dies with the component, so it cannot guard something that must outlive it.
- **Fix (`dd32fa0`):** an in-memory per-event lock (`client/src/lib/cardChargeLock.ts`, no storage, no card data), set when the card POST is sent, cleared only on paid, on a polled cancel of the locked order, or on a retry-safe error; polling resumes on reopen. X and tabs are disabled and "Não feche nem recarregue esta página" shows while a request is in flight.
- **Prevention:** (a) a guard against a repeated side effect must live as long as the side effect's uncertainty, not as long as the UI that triggered it; test it with close, reopen and remount, and prove the test red against the old component; (b) e2e: the fake Asaas keeps payments and has a flip endpoint (`POST /__payments/{id}/status`), then the app webhook is posted (`confirmFakePayment`); (c) the e2e has no SendGrid key, so every mail lands in `email_queue` and `latestEmailLink` reads the newest link of a path from there; assert it as a boolean, never print the link; (d) run one spec as `pnpm run test:e2e <file> --project=X` (file first; `-- --project` ignores the filter). Rules added to `frontend.md`, `testing.md`, `security.md`.

## 2026-10-28 — guest checkout (ADR-017 Stage 2): removing the signup code weakened `email_verified`, found only by the final review

- **Symptom:** the whole-branch review proved three takeovers on a branch whose five gates were green: (C1) the "Ver em Meus Ingressos" link flipped `email_verified` on a squatter's password row, so the squatter's session then saw the victim's guest orders; (C2) `PUT /api/profile` changed the e-mail but kept `email_verified`; (C3) `DELETE /api/profile` by an unverified squatter deleted the victim's paid guest orders. A fourth (I1): the admin "generate reset link" signed a token without `pv`, so every link it made was rejected.
- **Root cause:** Stage 1 removed the signup code, so `email_verified` stopped meaning "this password holder owns the mailbox", but Stage 2 still used it as the gate for showing guest orders. Every path that sets `email_verified` or changes `users.email` had to be re-audited and nobody listed them. The admin route signed its own JWT instead of going through `middleware/auth.ts`, so a new claim check (`pv`) broke it silently.
- **Fix (0786ff7):** the verify link on an unverified password row mails a reset and answers 409; an unverified account cannot change its e-mail and a verified one loses `email_verified` when it changes; an unverified account with guest orders is not deleted. The admin link is signed in `auth.ts`.
- **Prevention:** (a) when a change weakens what a flag proves, grep every writer of that flag and of the field it protects, and write a regression test for each that fails on the old code; (b) token signers and verifiers live only in `server/middleware/auth.ts` (rule in `security.md`); (c) run the whole-branch review before the docs, not after.
- **Not a bug (owner, 2026-10-28):** a free **in-person** event keeps CPF/passport and address mandatory, as ADR-016 designed. Only free online events skip both. A report that the admin form does not hide those fields for free events was investigated and closed on this basis.

## 2026-10-28 — inline card checkout (ADR-017 Stage 3): a timeout is an unknown outcome, and a parse error quoted the card number

- **Symptom:** the Task 2 review found four ways a green branch could lose money or leak card data: an Asaas timeout or 5xx deleted the pending order while a real charge could exist (money taken, no ticket, the webhook finds nothing); any error after the charge call (for example the write of `asaasPaymentId`) also reached `deleteOrder`; a pending order's retry-safe 502 invited a second real charge; and the global JSON error handler echoed body-parser's `err.message`, which quotes part of the request body, so a malformed card submit could put a card number in the response and the log.
- **Root cause:** the old PIX/boleto pattern (any failure means delete the order and answer 502) assumes a failed request did not create the charge. A card charge breaks that: Asaas documents "Timeout não significa que a cobrança não foi criada". Separately, framework error messages are not safe strings once a body can carry card data.
- **Fix:** once the charge request was sent the order is never deleted. A definite rejection (400 decline; 401/403/404/429) deletes it. An unknown outcome keeps it and answers 202 `payment_pending_confirmation` (or 201 if already paid), and check-status looks the charge up by `externalReference`. The QR and every row a webhook finalize needs are created before the charge, because a webhook can arrive before the API response. The parse failure answers a fixed 400 and logs nothing from the error.
- **Prevention:** (a) for a payment provider, classify each failure as definite or unknown, and never undo local state on an unknown one; (b) create what the webhook's finalize needs before the call that triggers the webhook; (c) in a card route log ids, error names and codes only, never `err.message`, and answer parse errors with fixed text; prove it with a console spy plus a DB dump scan for the test PAN and CVV; (d) research the provider docs (cited) before coding a payment change: the timeout page, the risk-analysis events and the `dueDate` rule all came from that research and changed the design. Rules added to `security.md` and `backend.md`.

## 2026-10-29 — deploy-B prep: the Turnstile site key would never have reached the prod bundle, and nginx would 504 a card charge

- **Symptom:** while preparing deploy B, two config gaps showed up that every gate (unit, integration, e2e, sandbox rehearsal) had missed. (1) `vite.config.ts` sets `root: client/` and no `envDir`, so `vite build` reads `.env*` only from `frontend/client/`. The natural place for `VITE_TURNSTILE_SITE_KEY` is `frontend/.env`, next to `TURNSTILE_SECRET_KEY`, and a probe build showed 0 hits there. The result would have been a client that sends no token while the server, fail closed in production, answers 403 to every guest and card order. The deploy smoke test (`/api/events` 200) would still have passed. (2) The repo nginx config had no `proxy_read_timeout` (default 60 s), while the card POST waits up to 90 s for Asaas, so nginx would answer 504 while the charge went on.
- **Root cause:** `VITE_TURNSTILE_SITE_KEY` is the first `VITE_` key the client reads, so the prod build's env path was never exercised. e2e and the staging rehearsal pass it through the process env in dev mode, which hides the `envDir` default. The nginx timeout was written down as a deploy note, not as config.
- **Fix:** `envDir: frontend/` plus a build plugin that fails a production build without the site key (the deploy then stops before the cutover); `proxy_read_timeout 120s` on both proxy blocks. Proved by probe builds: no key → exit 1; key in `frontend/.env` → in the bundle; server secrets in the same file → 0 hits. e2e 125 passed.
- **Prevention:** (a) a new build-time env var gets a probe build that greps `dist/public` for a marker value from the file prod will use; (b) a deploy note that names a config value becomes a change in the tracked config file in the same stage. Rule added to `deployment.md`.

## 2026-10-30 — a zod 4 migration was planned for a CVE that had been rejected

- **Symptom:** the deps handoff asked the owner to choose between accepting CVE-2023-54404 in `.trivyignore.yaml` and migrating to zod 4 now, from #27's CI log of 2026-10-28 13:06 UTC.
- **Root cause:** the CNA rejected the CVE at 22:17 UTC the same day, and trivy's database dropped it. A CI log is a snapshot of the scanner database on that day. The plan was written from the log, without re-scanning.
- **Fix:** re-scanned with today's database and read the NVD record (`vulnStatus: Rejected`). The PR shrank to `body-parser` + `multer`. The owner chose no zod change, and the zod 4 migration stays a backlog item ([[70-Operations/Security-Backlog|Security Backlog]] #28).
- **Prevention:** before planning a fix or an accept for a scanner finding, re-run trivy with a fresh database. Check the CVE's NVD `vulnStatus` (Rejected or Disputed) and the GHSA `withdrawn_at`. The same pass found the reverse case: `body-parser` looked like routine hygiene but crashes the process from one anonymous request. Test reachability with the advisory's own regression payload, not a guessed one; two guessed payloads did not trigger the crash.

## 2026-11-02 — a test password on a feature branch failed gitleaks on every PR

- **Symptom:** PR #28 (deps only) went red in "Secrets in git history (gitleaks)": `generic-api-key` in `guestCheckout.integration.test.ts`, a file that PR does not touch.
- **Root cause:** CI runs `gitleaks git --log-opts="--all"` on a full-history checkout, so it scans every pushed branch. A high-entropy fixture password (`newPassword: "…"`) committed on the guest-stack branches on 2026-10-28 has failed every PR since that push, and no later edit removes it from history.
- **Fix:** one exact fingerprint (`commit:file:rule:line`) in a root `.gitleaksignore`. A path or rule allowlist would weaken the scan for real secrets.
- **Prevention:** run `gitleaks git --log-opts="--all" --redact .` before asking the owner to push any branch, not only the PR branch. Keep test passwords low-entropy (for example `test-password-1`). When the security job fails at an early step, the later steps (trivy) were skipped: re-run them locally before calling the PR green.

## 2026-11-04 — a new integration test broke an untouched one in CI only

- **Symptom:** PR #31 "Run Tests" failed in `lookupEmail.integration.test.ts` ("answers found:false for a valid CPF with no account" got `found: true`). That file was not changed, and the whole integration folder passed locally.
- **Root cause:** the new `dashboardOnlineEvents.integration.test.ts` seeded a user with the fixed CPF `111.444.777-35`, which is lookupEmail's "no account" CPF. Integration files run in parallel against one database, so whenever the two overlapped (CI timing), the lookup found the seeded user.
- **Fix:** the dashboard test seeds a random CPF per run (9154fcd).
- **Prevention:** integration fixtures never use a fixed CPF, e-mail or id: generate them per run (`makeCpf()`, `randomUUID()`). Before adding a fixed value, grep `server/test/integration/` for it — another file may rely on it being absent.

## 2026-12-02 — the Comunicado missed courtesy attendees, and template values could pull in the meeting link

- **Symptom:** while turning the Comunicado into the event reminder, two gaps showed up. (1) "Participantes" joined `orders.user_id → users.email`, but a courtesy ticket's e-mail goes to the attendee (`courtesy_attendees.email`), who is not the redeeming account, so attendees redeemed by someone else never got a Comunicado. (2) The review of the new `{link_acesso}` variable found that `renderTemplate` substituted one variable per regex pass: a name or event title containing `{link_acesso}` was expanded again into the meeting URL, even when the template never used the tag and the send guard passed. Values were also inserted with a string replacement, so `$&`/`$1` in a password expanded.
- **Root cause:** (1) the audience query addressed the account, not the ticket holder. (2) Substitution re-scanned already substituted text, and the replacement was a string, not a function.
- **Fix:** the participants query left-joins `courtesy_attendees` and prefers the attendee's e-mail/name. `renderTemplate` substitutes in one pass with a replacer function. Variable values are HTML-escaped for the body; the subject's line breaks are collapsed. Tests: `communicate.integration.test.ts`, `communicateEmail.test.ts`, `templateRenderer.test.ts` (each failed before the fix).
- **Prevention:** an e-mail audience is the person who holds the ticket: for a courtesy order that is the attendee, never `orders.user_id`. A template renderer substitutes in a single pass with a replacer function and escapes values for the context (HTML body vs plain-text subject); a guard that checks only the raw template is not enough when values can contain tags.

## 2026-12-02 — Security Scans red on prod: an unused dependency and a CVE published overnight

- **Symptom:** the #33/#34 merge runs (2026-12-01) deployed, but "Security Scans" failed on `react-router` 7.18.3 (CVE-2026-139995, CVE-2026-139996). A fresh trivy database the next day added `ws` 8.21.3 (CVE-2026-140009, memory-exhaustion DoS via automatic pongs), which was not in the CI log.
- **Root cause:** `react-router-dom` was added in Oct 2025 (44871cb) and never imported; the app routes with wouter. `ws` is real: the print terminal's `WebSocketServer` and the Neon driver in `server/db.ts`.
- **Fix:** removed `react-router-dom`; `ws` `^8.18.0` → `^8.23.1`. trivy 0.75.0 with CI's flags and a fresh database exits 0; advisories checked live (`gh api /advisories?cve_id=…`, none withdrawn).
- **Prevention:** before fixing a scanner finding, re-scan with a fresh database (findings appear and disappear daily) and check whether the package is imported at all: removing an unused dependency beats bumping it. Locally, add `--skip-dirs frontend/node_modules`, which CI's scan job never installs (otherwise bcrypt's bundled Dockerfile shows up as two HIGH misconfigs).
- **Same PR, a flaky test:** the fix PR's first CI run failed in `certificatePreview.integration.test.ts` ("writes nothing"), which compared whole-table counts of certificates/NPS while other integration files insert into them in parallel (certs 5 → 6, nps_event 4 → 5). The counts are now scoped to the test's admin and event; an injected write for them still fails the test. Prevention: a "writes nothing" assertion counts only rows the code under test could write (its user/event ids), never a whole table; same family as the 2026-11-04 fixed-CPF lesson.

## 2026-12-03 — picking an NPS answer turned /perfil white (Chrome Translate)

- **Symptom:** in the certificate NPS dialog, picking an answer in "Como você se sentiu participando do nosso Workshop?" blanked the whole page (video from Chrome on Windows). 87 people had already generated certificates through the same form.
- **Root cause:** Chrome Translate (and some extensions) wrap every text node in `<font>`. Radix Select moves the placeholder and the picked item's bare text node in and out of the trigger, so React's `removeChild` threw `NotFoundError: The node to be removed is not a child of this node`. The app has no error boundary, so the whole React root unmounted. `client/index.html` declared `lang="en"`, which makes Chrome offer to translate the Portuguese site.
- **Fix:** `components/ui/select.tsx` wraps the `SelectValue` placeholder/children and the `SelectItem` text in a `<span>`. React now only removes spans, whose parent never changes. `index.html` now declares `lang="pt-BR"`.
- **Why tests missed it:** no e2e test opened the user's NPS dialog (`certificate-preview.spec.ts` covered only the admin preview), and the component test never picked `workshopFeeling`. Neither suite rewrote the page text the way Translate does. Both now do, and both fail on cc30c3b.
- **Prevention:** text that a Radix primitive moves through a portal or swaps in and out (Select value/placeholder/ItemText) must sit inside an element, never be a bare text node. Open follow-up: a root error boundary, so a render crash shows an error screen instead of a white page.
