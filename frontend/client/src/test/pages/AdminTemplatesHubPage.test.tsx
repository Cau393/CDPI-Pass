import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";

vi.mock("wouter", () => ({
  useSearch: () => "?tab=comunicado",
  Link: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}));
vi.mock("../../pages/AdminCourtesyTemplatePage", () => ({ default: () => <div /> }));
vi.mock("../../pages/AdminReminderTemplatePage", () => ({ default: () => <div /> }));

import AdminTemplatesHubPage from "../../pages/AdminTemplatesHubPage";

describe("AdminTemplatesHubPage — aba comunicado", () => {
  it("points to the unified Comunicado screen", async () => {
    render(<AdminTemplatesHubPage />);
    expect(
      screen.getByText("O comunicado agora é escrito, visualizado e enviado em uma única tela."),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Abrir Comunicado" })).toHaveAttribute(
      "href",
      "/admin/comunicado/envio-em-massa",
    );
  });
});
