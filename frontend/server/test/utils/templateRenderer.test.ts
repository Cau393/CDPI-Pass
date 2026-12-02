import { describe, expect, it } from "vitest";
import { renderTemplate } from "../../utils/templateRenderer";

describe("renderTemplate", () => {
  it("replaces every occurrence of a tag and leaves unknown tags alone", () => {
    expect(
      renderTemplate("{nome}, {nome} — {outro}", { nome: "Ana" }),
    ).toBe("Ana, Ana — {outro}");
  });

  it("inserts values literally, even when they contain $ replacement patterns", () => {
    // A meeting password or a name may contain `$&`, `$1` or `$$`; String.replace
    // with a string replacement would expand them instead of inserting them.
    expect(
      renderTemplate("Senha: {senha}", { senha: "a$&b$1c$$d$`e$'f" }),
    ).toBe("Senha: a$&b$1c$$d$`e$'f");
  });

  it("never re-expands a tag that appears inside a substituted value", () => {
    // A recipient name or event title containing `{link_acesso}` must not pull
    // the meeting link into a template that never asked for it.
    expect(
      renderTemplate("Olá {nome} — {evento}", {
        nome: "{link_acesso}",
        evento: "{nome}",
        link_acesso: "https://meet.example.com/secret",
      }),
    ).toBe("Olá {link_acesso} — {nome}");
  });
});
