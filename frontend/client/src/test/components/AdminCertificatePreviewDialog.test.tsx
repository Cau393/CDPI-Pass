import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const apiRequest = vi.fn();
vi.mock("@/lib/queryClient", async (importActual) => {
  const actual = await importActual<typeof import("@/lib/queryClient")>();
  return {
    ...actual,
    apiRequest: (...a: Parameters<typeof actual.apiRequest>) => apiRequest(...a),
  };
});

import { AdminCertificatePreviewDialog } from "../../components/AdminCertificatePreviewDialog";

const day = 86_400_000;
const iso = (offset: number) => new Date(Date.now() + offset * day).toISOString();

const EVENTS = [
  { id: "past", title: "Evento Passado", date: iso(-10), certificateTemplateUrl: "https://s3/t.docx" },
  { id: "late", title: "Evento Tardio", date: iso(20), certificateTemplateUrl: "https://s3/t2.docx" },
  { id: "soon", title: "Evento Próximo", date: iso(5), certificateTemplateUrl: "https://s3/t3.docx" },
  { id: "bare", title: "Evento Sem Template", date: iso(10), certificateTemplateUrl: null },
];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function renderDialog() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <AdminCertificatePreviewDialog />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  apiRequest.mockImplementation(async (method: string, url: string) => {
    if (method === "GET" && url === "/api/admin/events") return json(EVENTS);
    throw new Error(`unexpected ${method} ${url}`);
  });
});

afterEach(() => vi.useRealTimers());

async function openDialog() {
  const user = userEvent.setup();
  renderDialog();
  await user.click(screen.getByRole("button", { name: /Visualizar Certificado/i }));
  return user;
}

describe("AdminCertificatePreviewDialog", () => {
  it("does not fetch events until the dialog is opened", () => {
    renderDialog();
    expect(apiRequest).not.toHaveBeenCalled();
  });

  it("lists only upcoming events in ascending date order and disables the one without template", async () => {
    await openDialog();
    const radios = await screen.findAllByRole("radio");
    expect(radios).toHaveLength(3);
    expect(screen.queryByText("Evento Passado")).not.toBeInTheDocument();
    const titles = radios.map((r) => document.querySelector(`label[for="${r.id}"]`)?.textContent ?? "");
    expect(titles[0]).toMatch(/Evento Próximo/);
    expect(titles[1]).toMatch(/Evento Sem Template/);
    expect(titles[2]).toMatch(/Evento Tardio/);
    expect(screen.getByText(/Evento Sem Template/)).toHaveTextContent(/sem template/i);
    expect(screen.getByRole("radio", { name: /Evento Sem Template/ })).toBeDisabled();
    expect(screen.getByRole("radio", { name: /Evento Próximo/ })).not.toBeDisabled();
  });

  it("shows an empty state when there are no upcoming events", async () => {
    apiRequest.mockResolvedValue(json([EVENTS[0]]));
    await openDialog();
    expect(await screen.findByText(/Nenhum evento futuro/i)).toBeInTheDocument();
  });

  it("posts the chosen eventId and renders the open link", async () => {
    const user = await openDialog();
    apiRequest.mockImplementation(async (method: string, url: string) => {
      if (method === "POST") return json({ certificateUrl: "https://s3.test/c.pdf?sig=1" });
      return json(EVENTS);
    });
    await user.click(await screen.findByRole("radio", { name: /Evento Próximo/ }));
    await user.click(screen.getByRole("button", { name: /Gerar prévia/i }));

    const link = await screen.findByRole("link", { name: /Abrir certificado/i });
    expect(link).toHaveAttribute("href", "https://s3.test/c.pdf?sig=1");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(apiRequest).toHaveBeenCalledWith("POST", "/api/admin/certificates/preview", { eventId: "soon" });
  });

  it("shows the server message inline when generation fails", async () => {
    const user = await openDialog();
    apiRequest.mockImplementation(async (method: string) => {
      if (method === "POST") throw new Error('409: {"message":"Você já tem um certificado emitido para este evento."}');
      return json(EVENTS);
    });
    await user.click(await screen.findByRole("radio", { name: /Evento Próximo/ }));
    await user.click(screen.getByRole("button", { name: /Gerar prévia/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/já tem um certificado emitido/i);
  });

  it("shows the pending text and disables controls while generating, then resets on another pick", async () => {
    const user = await openDialog();
    let resolvePost!: (r: Response) => void;
    apiRequest.mockImplementation((method: string) =>
      method === "POST" ? new Promise<Response>((r) => (resolvePost = r)) : Promise.resolve(json(EVENTS)),
    );
    await user.click(await screen.findByRole("radio", { name: /Evento Próximo/ }));
    await user.click(screen.getByRole("button", { name: /Gerar prévia/i }));
    expect(await screen.findByText(/Gerando… pode levar até 40 segundos/)).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /Evento Tardio/ })).toBeDisabled();

    resolvePost(json({ certificateUrl: "https://s3.test/c.pdf" }));
    await screen.findByRole("link", { name: /Abrir certificado/i });
    await user.click(screen.getByRole("radio", { name: /Evento Tardio/ }));
    await waitFor(() => expect(screen.queryByRole("link", { name: /Abrir certificado/i })).not.toBeInTheDocument());
  });

  it("does not close while the preview is being generated", async () => {
    const user = await openDialog();
    apiRequest.mockImplementation((method: string) =>
      method === "POST" ? new Promise<Response>(() => {}) : Promise.resolve(json(EVENTS)),
    );
    await user.click(await screen.findByRole("radio", { name: /Evento Próximo/ }));
    await user.click(screen.getByRole("button", { name: /Gerar prévia/i }));
    await screen.findByText(/Gerando…/);
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByText(/Gerando…/)).toBeInTheDocument();
  });

  it("shows a generic message when the error body is not JSON (proxy HTML page)", async () => {
    const user = await openDialog();
    apiRequest.mockImplementation(async (method: string) => {
      if (method === "POST") throw new Error("502: <html><body>Bad Gateway</body></html>");
      return json(EVENTS);
    });
    await user.click(await screen.findByRole("radio", { name: /Evento Próximo/ }));
    await user.click(screen.getByRole("button", { name: /Gerar prévia/i }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Não foi possível gerar a prévia. Tente novamente em instantes.");
    expect(alert).not.toHaveTextContent(/html/i);
  });

  it("names the event radio group", async () => {
    await openDialog();
    expect(await screen.findByRole("radiogroup", { name: "Eventos futuros" })).toBeInTheDocument();
  });
});
