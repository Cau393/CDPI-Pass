import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { getQueryFn } from "../../lib/queryClient";
import { reminderStarter } from "@shared/communicateVariables";

const EVENT_ID = "00000000-0000-4000-8000-000000000001";
const toastSpy = vi.hoisted(() => vi.fn());
vi.mock("../../hooks/use-toast", () => ({ useToast: () => ({ toast: toastSpy }) }));
const searchRef = vi.hoisted(() => ({ value: `?evento=00000000-0000-4000-8000-000000000001` }));
vi.mock("wouter", () => ({
  useSearch: () => searchRef.value,
  useLocation: () => ["/admin/comunicado/envio-em-massa", () => {}],
  Link: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}));

// Tiptap does not initialize ProseMirror in jsdom: stable stub (see AdminReminderTemplatePage test).
const editorState = vi.hoisted(() => ({
  html: "<p></p>",
  onUpdate: null as null | ((arg: { editor: unknown }) => void),
  insertContent: vi.fn(),
}));
vi.mock("@tiptap/react", () => {
  const run = vi.fn();
  const editor: Record<string, unknown> = {
    getHTML: () => editorState.html,
    commands: { setContent: vi.fn((html: string) => { editorState.html = html; }), clearContent: vi.fn(), focus: vi.fn() },
    can: () => ({ undo: () => false, redo: () => false }),
    isActive: () => false,
    chain: () => ({
      focus: () => ({
        insertContent: (tag: string) => {
          editorState.insertContent(tag);
          return { run };
        },
        toggleBold: () => ({ run }),
        toggleItalic: () => ({ run }),
        toggleUnderline: () => ({ run }),
        setTextAlign: () => ({ run }),
        toggleBulletList: () => ({ run }),
        toggleOrderedList: () => ({ run }),
        undo: () => ({ run }),
        redo: () => ({ run }),
      }),
    }),
  };
  return {
    useEditor: (config: { onUpdate?: (a: { editor: unknown }) => void }) => {
      editorState.onUpdate = config?.onUpdate ?? null;
      return editor;
    },
    EditorContent: () => <div role="textbox" aria-multiline data-testid="tiptap-editor" />,
  };
});

import AdminCommunicateMassSendPage from "../../pages/AdminCommunicateMassSendPage";

type Call = { method: string; url: string; body: unknown };
let calls: Call[];
let template: { body: string; subject: string };
let events: Array<Record<string, unknown>>;
let sendFormData: FormData | undefined;
let sendStatus: number;
let patchDelay: Promise<void> | null;
let previewResponse: { subject: string; html: string; warning: string | null };
let templateHandler: ((url: string) => Promise<Response> | null) | null;
let templateById: Record<string, { body: string; subject: string }>;
let testGcTime: number;
let lastClient: QueryClient;

function ev(over: Record<string, unknown> = {}) {
  return {
    id: EVENT_ID,
    title: "Workshop Teste",
    date: "2026-12-10T22:30:00.000Z",
    modality: "presencial",
    ...over,
  };
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

function renderPage() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: testGcTime, queryFn: getQueryFn({ on401: "throw" }) }, mutations: { retry: false } },
  });
  lastClient = client;
  return render(
    <QueryClientProvider client={client}>
      <AdminCommunicateMassSendPage />
    </QueryClientProvider>,
  );
}

function typeInEditor(html: string) {
  editorState.html = html;
  editorState.onUpdate?.({ editor: { getHTML: () => html } });
}

beforeEach(() => {
  calls = [];
  sendStatus = 202;
  templateHandler = null;
  templateById = {};
  testGcTime = 0;
  patchDelay = null;
  editorState.html = "<p></p>";
  editorState.insertContent.mockClear();
  searchRef.value = `?evento=${EVENT_ID}`;
  events = [ev()];
  template = { body: "<p>Olá {nome}</p>", subject: "Lembrete {evento}" };
  previewResponse = { subject: "Lembrete Workshop Teste", html: "<html><body>Oi Maria</body></html>", warning: null };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      let body: unknown = init?.body;
      if (typeof body === "string") body = JSON.parse(body);
      calls.push({ method, url, body });
      if (url.endsWith("/api/admin/events")) return json(events);
      if (url.endsWith("/communicate-template") && method === "GET") {
        const handled = templateHandler?.(url);
        if (handled) return handled;
        const id = url.split("/").at(-2) ?? "";
        return json(templateById[id] ?? template);
      }
      if (url.endsWith("/communicate-template") && method === "PATCH") {
        if (patchDelay) await patchDelay;
        return json({ ok: true });
      }
      if (url.endsWith("/communicate-recipient-counts"))
        return json({ participants: 12, unredeemed: 3, participantsAndUnredeemed: 15 });
      if (url.endsWith("/communicate-preview")) return json(previewResponse);
      if (url.endsWith("/communicate-test-send")) return json({ sentTo: "admin@cdpi.dev" });
      if (url.endsWith("/communicate-send")) {
        sendFormData = init?.body as FormData;
        return sendStatus === 202 ? json({ queued: true }, 202) : json({ message: "falhou" }, sendStatus);
      }
      return new Response("nf", { status: 404 });
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const callsTo = (suffix: string, method?: string) =>
  calls.filter((c) => c.url.endsWith(suffix) && (!method || c.method === method));

describe("AdminCommunicateMassSendPage", () => {
  it("preselects the event from ?evento= and loads its template and counts", async () => {
    renderPage();
    expect(await screen.findByRole("combobox")).toHaveTextContent("Workshop Teste");
    expect(await screen.findByLabelText("Assunto")).toHaveValue("Lembrete {evento}");
    expect(await screen.findByText(/12 participantes/)).toBeInTheDocument();
    expect(screen.getByText(/Presencial/)).toBeInTheDocument();
    expect(callsTo("/communicate-template", "GET")).toHaveLength(1);
  });

  it("shows the empty state when no event is chosen", async () => {
    searchRef.value = "";
    renderPage();
    expect(await screen.findByText("1. Escolha o evento")).toBeInTheDocument();
    expect(screen.getByText("3. Envie")).toBeInTheDocument();
  });

  it("requests the preview with the draft and renders the sandboxed iframe and rendered subject", async () => {
    renderPage();
    const frame = await screen.findByTitle("Prévia do e-mail");
    expect(frame).toHaveAttribute("sandbox", "");
    expect(frame).toHaveAttribute("srcdoc", previewResponse.html);
    expect(screen.getByText("Lembrete Workshop Teste")).toBeInTheDocument();
    const req = callsTo("/communicate-preview", "POST")[0];
    expect(req.body).toEqual({ subject: "Lembrete {evento}", body: "<p>Olá {nome}</p>", mode: "participants" });
  });

  it("inserts a variable at the editor cursor when the chip is clicked", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByTitle("Prévia do e-mail");
    await user.click(screen.getByRole("button", { name: "Inserir {nome}" }));
    expect(editorState.insertContent).toHaveBeenCalledWith("{nome}");
  });

  it("disables {link_acesso} on a presencial event and enables it on an online one", async () => {
    const { unmount } = renderPage();
    const disabledChip = await screen.findByRole("button", { name: "Inserir {link_acesso} (só online)" });
    expect(disabledChip).toBeDisabled();
    expect(disabledChip).toHaveClass("bg-muted", "text-muted-foreground");
    expect(disabledChip).not.toHaveClass("bg-secondary");
    unmount();
    events = [ev({ modality: "online" })];
    renderPage();
    await waitFor(() => expect(screen.getByRole("button", { name: "Inserir {link_acesso}" })).toBeEnabled());
  });

  it.each([
    ["presencial", "{local}"],
    ["online", "{link_acesso}"],
  ])("fills the %s reminder starter into subject and body", async (modality, marker) => {
    events = [ev({ modality })];
    template = { body: "", subject: "" };
    const user = userEvent.setup();
    renderPage();
    const empty = await screen.findByText("Este evento ainda não tem comunicado.");
    expect(empty).toBeInTheDocument();
    await user.click(screen.getAllByRole("button", { name: "Usar modelo de lembrete" })[1]);
    const starter = reminderStarter(modality);
    expect(await screen.findByLabelText("Assunto")).toHaveValue(starter.subject);
    expect(starter.body).toContain(marker);
    await waitFor(() => {
      const req = callsTo("/communicate-preview", "POST").at(-1);
      expect((req?.body as { body: string }).body).toBe(starter.body);
    });
  });

  it("asks before replacing a non-empty draft with the starter", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByTitle("Prévia do e-mail");
    await user.click(screen.getByRole("button", { name: "Usar modelo de lembrete" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(screen.getByLabelText("Assunto")).toHaveValue("Lembrete {evento}");
    await user.click(within(dialog).getByRole("button", { name: "Substituir" }));
    expect(screen.getByLabelText("Assunto")).toHaveValue(reminderStarter("presencial").subject);
  });

  it("shows the preview warning and disables sending when the guard fails", async () => {
    template = { body: "<p>Acesse {link_acesso}</p>", subject: "Oi" };
    previewResponse = { ...previewResponse, warning: "{link_acesso} só existe em eventos online. Remova a variável para enviar este comunicado." };
    renderPage();
    await waitFor(() => expect(screen.getAllByText(/só existe em eventos online/).length).toBeGreaterThan(0));
    await waitFor(() => expect(screen.getByRole("button", { name: /Enviar para 12 pessoas/ })).toBeDisabled());
  });

  it("confirm dialog restates count and rendered subject", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByTitle("Prévia do e-mail");
    await user.click(await screen.findByRole("button", { name: /Enviar para 12 pessoas/ }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Lembrete Workshop Teste")).toBeInTheDocument();
    expect(within(dialog).getByText(/Participantes —/)).toBeInTheDocument();
    expect(within(dialog).getByText("12 pessoas")).toHaveClass("font-semibold");
    expect(within(dialog).getByText(/não pode ser desfeito/)).toBeInTheDocument();
    expect(callsTo("/communicate-send", "POST")).toHaveLength(0);
  });

  it("saves a dirty draft (PATCH) before queueing the send (POST)", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByTitle("Prévia do e-mail");
    typeInEditor("<p>Texto novo</p>");
    expect(await screen.findByText("Rascunho não salvo")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: /Enviar para 12 pessoas/ })).toBeEnabled(), { timeout: 3000 });

    await user.click(await screen.findByRole("button", { name: /Enviar para 12 pessoas/ }));
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: /Enviar para 12 pessoas/ }));

    await waitFor(() => expect(callsTo("/communicate-send", "POST")).toHaveLength(1));
    const writes = calls.filter(
      (c) => c.method !== "GET" && (c.url.endsWith("/communicate-template") || c.url.endsWith("/communicate-send")),
    );
    expect(writes.map((c) => `${c.method} ${c.url.split("/").pop()}`)).toEqual([
      "PATCH communicate-template",
      "POST communicate-send",
    ]);
    expect(writes[0].body).toEqual({ body: "<p>Texto novo</p>", subject: "Lembrete {evento}" });
    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(expect.objectContaining({ title: "Comunicado enfileirado" })),
    );
  });

  it("sends a test with the current draft and toasts the recipient", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByTitle("Prévia do e-mail");
    await user.click(screen.getByRole("button", { name: "Enviar teste para mim" }));
    await waitFor(() => expect(callsTo("/communicate-test-send", "POST")).toHaveLength(1));
    expect(callsTo("/communicate-test-send", "POST")[0].body).toEqual({
      subject: "Lembrete {evento}",
      body: "<p>Olá {nome}</p>",
    });
    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({ title: "E-mail de teste enviado para admin@cdpi.dev" }),
      ),
    );
  });

  it("truncates the event selector label so a long title cannot overflow", async () => {
    renderPage();
    const trigger = await screen.findByRole("combobox");
    expect(trigger).toHaveClass("min-w-0");
    await waitFor(() => expect(trigger).toHaveTextContent("Workshop Teste"));
    expect(within(trigger).getByText(/Workshop Teste/)).toHaveClass("truncate");
  });

  describe("switching event with unsaved edits", () => {
    const OTHER_ID = "00000000-0000-4000-8000-000000000002";
    async function pickOther(user: ReturnType<typeof userEvent.setup>) {
      await user.click(screen.getByRole("combobox"));
      await user.click(await screen.findByText(/Outro Evento/));
    }

    it("asks before discarding a dirty draft, and keeps it on 'Continuar editando'", async () => {
      events = [ev(), ev({ id: OTHER_ID, title: "Outro Evento" })];
      const user = userEvent.setup();
      renderPage();
      await screen.findByTitle("Prévia do e-mail");
      typeInEditor("<p>Texto novo</p>");
      await screen.findByText("Rascunho não salvo");
      await pickOther(user);
      const dialog = await screen.findByRole("alertdialog");
      expect(within(dialog).getByText("Descartar alterações?")).toBeInTheDocument();
      await user.click(within(dialog).getByRole("button", { name: "Continuar editando" }));
      expect(screen.getByRole("combobox")).toHaveTextContent("Workshop Teste");
      expect(screen.getByText("Rascunho não salvo")).toBeInTheDocument();
    });

    it("switches after 'Descartar e trocar'", async () => {
      events = [ev(), ev({ id: OTHER_ID, title: "Outro Evento" })];
      const user = userEvent.setup();
      renderPage();
      await screen.findByTitle("Prévia do e-mail");
      typeInEditor("<p>Texto novo</p>");
      await screen.findByText("Rascunho não salvo");
      await pickOther(user);
      const dialog = await screen.findByRole("alertdialog");
      await user.click(within(dialog).getByRole("button", { name: "Descartar e trocar" }));
      await waitFor(() => expect(screen.getByRole("combobox")).toHaveTextContent("Outro Evento"));
      await waitFor(() => expect(screen.getByText("Salvo")).toBeInTheDocument());
    });

    it("switches immediately when the draft is clean", async () => {
      events = [ev(), ev({ id: OTHER_ID, title: "Outro Evento" })];
      const user = userEvent.setup();
      renderPage();
      await screen.findByTitle("Prévia do e-mail");
      await pickOther(user);
      await waitFor(() => expect(screen.getByRole("combobox")).toHaveTextContent("Outro Evento"));
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    });
  });

  describe("attachment after send", () => {
    const file = () => new File(["x"], "anexo.pdf", { type: "application/pdf" });
    async function attachAndSend(user: ReturnType<typeof userEvent.setup>) {
      await user.click(await screen.findByRole("button", { name: /Enviar para 12 pessoas/ }));
      const dialog = await screen.findByRole("alertdialog");
      await user.click(within(dialog).getByRole("button", { name: /Enviar para 12 pessoas/ }));
    }
    async function openDialog(user: ReturnType<typeof userEvent.setup>) {
      await user.click(await screen.findByRole("button", { name: /Enviar para 12 pessoas/ }));
      return screen.findByRole("alertdialog");
    }

    it("clears the attachment after a successful send", async () => {
      const user = userEvent.setup();
      renderPage();
      await screen.findByTitle("Prévia do e-mail");
      await user.upload(screen.getByLabelText("Anexo (opcional)"), file());
      await attachAndSend(user);
      await waitFor(() => expect(callsTo("/communicate-send", "POST")).toHaveLength(1));
      expect((sendFormData as FormData).get("attachment")).toBeInstanceOf(File);
      await waitFor(() =>
        expect(toastSpy).toHaveBeenCalledWith(expect.objectContaining({ title: "Comunicado enfileirado" })),
      );
      const dialog = await openDialog(user);
      expect(within(dialog).queryByText("anexo.pdf")).not.toBeInTheDocument();
    });

    it("keeps the attachment after a failed send", async () => {
      sendStatus = 500;
      const user = userEvent.setup();
      renderPage();
      await screen.findByTitle("Prévia do e-mail");
      await user.upload(screen.getByLabelText("Anexo (opcional)"), file());
      await attachAndSend(user);
      await waitFor(() =>
        expect(toastSpy).toHaveBeenCalledWith(expect.objectContaining({ title: "Erro ao enfileirar" })),
      );
      const dialog = await openDialog(user);
      expect(within(dialog).getByText("anexo.pdf")).toBeInTheDocument();
    });
  });

  it("stays dirty when the draft is edited while a save is in flight", async () => {
    let release!: () => void;
    patchDelay = new Promise<void>((res) => { release = res; });
    const user = userEvent.setup();
    renderPage();
    await screen.findByTitle("Prévia do e-mail");
    act(() => typeInEditor("<p>Primeira versão</p>"));
    await user.click(await screen.findByRole("button", { name: /Salvar/ }));
    await waitFor(() => expect(callsTo("/communicate-template", "PATCH")).toHaveLength(1));
    act(() => typeInEditor("<p>Segunda versão</p>"));
    await screen.findByText("Rascunho não salvo");
    release();
    await waitFor(() => expect(toastSpy).toHaveBeenCalledWith(expect.objectContaining({ title: "Comunicado salvo" })));
    expect(screen.getByText("Rascunho não salvo")).toBeInTheDocument();
  });

  it("marks the draft clean when nothing changed during the save", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByTitle("Prévia do e-mail");
    typeInEditor("<p>Primeira versão</p>");
    await user.click(await screen.findByRole("button", { name: /Salvar/ }));
    await waitFor(() => expect(screen.getByText("Salvo")).toBeInTheDocument());
  });

  describe("event switch guards", () => {
    const OTHER_ID = "00000000-0000-4000-8000-000000000002";
    const sendBtn = () => screen.getByRole("button", { name: /Enviar para 12 pessoas/ });
    async function switchToOther(user: ReturnType<typeof userEvent.setup>) {
      await user.click(screen.getByRole("combobox"));
      await user.click(await screen.findByText(/Outro Evento/));
      await waitFor(() => expect(screen.getByRole("combobox")).toHaveTextContent("Outro Evento"));
    }

    it("never offers the previous event's draft while the new template loads", async () => {
      events = [ev(), ev({ id: OTHER_ID, title: "Outro Evento" })];
      let release!: () => void;
      templateHandler = (url) =>
        url.includes(OTHER_ID)
          ? new Promise<Response>((res) => {
              release = () => res(json({ body: "<p>Outro corpo</p>", subject: "Assunto outro" }));
            })
          : null;
      const user = userEvent.setup();
      renderPage();
      await screen.findByTitle("Prévia do e-mail");
      await switchToOther(user);

      expect(screen.getByLabelText("Assunto")).toHaveValue("");
      expect(screen.getByLabelText("Assunto")).toBeDisabled();
      expect(screen.queryByTitle("Prévia do e-mail")).not.toBeInTheDocument();
      await waitFor(() => expect(sendBtn()).toBeDisabled());
      expect(screen.getByRole("button", { name: "Enviar teste para mim" })).toBeDisabled();
      expect(callsTo("/communicate-test-send", "POST")).toHaveLength(0);

      release();
      await waitFor(() => expect(screen.getByLabelText("Assunto")).toHaveValue("Assunto outro"));
      await waitFor(() => expect(sendBtn()).toBeEnabled(), { timeout: 3000 });
    });

    it("keeps everything disabled and shows the error when the new template fails to load", async () => {
      events = [ev(), ev({ id: OTHER_ID, title: "Outro Evento" })];
      templateHandler = (url) => (url.includes(OTHER_ID) ? Promise.resolve(json({ message: "boom" }, 500)) : null);
      const user = userEvent.setup();
      renderPage();
      await screen.findByTitle("Prévia do e-mail");
      await switchToOther(user);

      expect(await screen.findByRole("alert")).toHaveTextContent(/Não foi possível carregar o comunicado salvo/);
      expect(screen.getByLabelText("Assunto")).toHaveValue("");
      expect(screen.getByLabelText("Assunto")).toBeDisabled();
      expect(sendBtn()).toBeDisabled();
      expect(screen.getByRole("button", { name: "Enviar teste para mim" })).toBeDisabled();
      expect(callsTo("/communicate-test-send", "POST")).toHaveLength(0);
      expect(callsTo("/communicate-preview", "POST").some((c) => c.url.includes(OTHER_ID))).toBe(false);
    });

    it("does not pair a cached event id with the previous event's body in a preview request", async () => {
      testGcTime = 60_000;
      events = [ev(), ev({ id: OTHER_ID, title: "Outro Evento" })];
      templateById = {
        [EVENT_ID]: { body: "<p>Corpo A</p>", subject: "Assunto A" },
        [OTHER_ID]: { body: "<p>Corpo B</p>", subject: "Assunto B" },
      };
      const user = userEvent.setup();
      renderPage();
      await waitFor(() => expect(screen.getByLabelText("Assunto")).toHaveValue("Assunto A"));
      await switchToOther(user);
      await waitFor(() => expect(screen.getByLabelText("Assunto")).toHaveValue("Assunto B"));
      await user.click(screen.getByRole("combobox"));
      await user.click((await screen.findAllByText(/Workshop Teste/)).at(-1)!);
      await waitFor(() => expect(screen.getByLabelText("Assunto")).toHaveValue("Assunto A"));
      await act(async () => {
        await new Promise((r) => setTimeout(r, 50));
      });

      for (const c of callsTo("/communicate-preview", "POST")) {
        const id = c.url.split("/").at(-2) ?? "";
        expect((c.body as { body: string }).body).toBe(templateById[id].body);
      }
    });
  });

  describe("send-time preview freshness", () => {
    it("blocks sending until the preview matches the draft and never shows a stale subject in the dialog", async () => {
      const user = userEvent.setup();
      renderPage();
      await screen.findByTitle("Prévia do e-mail");
      previewResponse = { ...previewResponse, subject: "Assunto renderizado novo" };
      act(() => typeInEditor("<p>Outro texto</p>"));

      const send = screen.getByRole("button", { name: /Enviar para 12 pessoas/ });
      expect(send).toBeDisabled();
      expect(screen.getByText("Atualizando prévia…")).toBeInTheDocument();

      await waitFor(() => expect(screen.getByRole("button", { name: /Enviar para 12 pessoas/ })).toBeEnabled(), { timeout: 3000 });
      await user.click(screen.getByRole("button", { name: /Enviar para 12 pessoas/ }));
      const dialog = await screen.findByRole("alertdialog");
      expect(within(dialog).getByText("Assunto renderizado novo")).toBeInTheDocument();
      expect(within(dialog).queryByText("Lembrete Workshop Teste")).not.toBeInTheDocument();
    });
  });

  describe("while sending and attachment removal", () => {
    it("makes the editor read-only while the send is in flight", async () => {
      let release!: () => void;
      patchDelay = new Promise<void>((res) => {
        release = res;
      });
      const user = userEvent.setup();
      renderPage();
      await screen.findByTitle("Prévia do e-mail");
      await user.upload(screen.getByLabelText("Anexo (opcional)"), new File(["x"], "anexo.pdf", { type: "application/pdf" }));
      act(() => typeInEditor("<p>Texto novo</p>"));
      await waitFor(() => expect(screen.getByRole("button", { name: /Enviar para 12 pessoas/ })).toBeEnabled(), { timeout: 3000 });
      await user.click(screen.getByRole("button", { name: /Enviar para 12 pessoas/ }));
      const dialog = await screen.findByRole("alertdialog");
      await user.click(within(dialog).getByRole("button", { name: /Enviar para 12 pessoas/ }));

      await waitFor(() => expect(screen.getByLabelText("Assunto")).toBeDisabled());
      expect(screen.getByRole("button", { name: "Inserir {nome}" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Usar modelo de lembrete" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Remover anexo" })).toBeDisabled();
      release();
      await waitFor(() => expect(screen.getByLabelText("Assunto")).toBeEnabled());
    });

    it("removes a chosen attachment with the Remover anexo button", async () => {
      const user = userEvent.setup();
      renderPage();
      await screen.findByTitle("Prévia do e-mail");
      expect(screen.queryByRole("button", { name: "Remover anexo" })).not.toBeInTheDocument();
      await user.upload(screen.getByLabelText("Anexo (opcional)"), new File(["x"], "anexo.pdf", { type: "application/pdf" }));
      await user.click(screen.getByRole("button", { name: "Remover anexo" }));
      expect(screen.queryByRole("button", { name: "Remover anexo" })).not.toBeInTheDocument();
      await user.click(await screen.findByRole("button", { name: /Enviar para 12 pessoas/ }));
      const dialog = await screen.findByRole("alertdialog");
      expect(within(dialog).queryByText("anexo.pdf")).not.toBeInTheDocument();
    });
  });

  it("caches the saved snapshot even when the draft changed while the save was in flight", async () => {
    let release!: () => void;
    patchDelay = new Promise<void>((res) => {
      release = res;
    });
    const user = userEvent.setup();
    renderPage();
    await screen.findByTitle("Prévia do e-mail");
    act(() => typeInEditor("<p>Primeira versão</p>"));
    await user.click(await screen.findByRole("button", { name: /Salvar/ }));
    await waitFor(() => expect(callsTo("/communicate-template", "PATCH")).toHaveLength(1));
    act(() => typeInEditor("<p>Segunda versão</p>"));
    release();
    await waitFor(() => expect(toastSpy).toHaveBeenCalledWith(expect.objectContaining({ title: "Comunicado salvo" })));
    expect(lastClient.getQueryData(["/api/admin/events", EVENT_ID, "communicate-template"])).toEqual({
      body: "<p>Primeira versão</p>",
      subject: "Lembrete {evento}",
    });
    expect(screen.getByText("Rascunho não salvo")).toBeInTheDocument();
  });
});
