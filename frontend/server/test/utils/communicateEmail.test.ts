import { describe, it, expect } from "vitest";
import {
  renderCommunicateMessage,
  buildCommunicateVariables,
  renderCommunicateDraft,
  buildCommunicateEmail,
} from "../../utils/communicateEmail";
import { communicateSendError } from "@shared/communicateVariables";

const baseEvent = {
  title: "Workshop <b>&\"",
  date: new Date("2026-12-03T01:30:00Z"),
  location: "Av. Paulista, 1000",
  modality: "presencial",
  meetingUrl: null,
  meetingPassword: null,
};
const onlineEvent = {
  ...baseEvent,
  title: "Webinar",
  location: "Zoom",
  modality: "online",
  meetingUrl: "https://meet.example.test/room?a=1&b=2",
  meetingPassword: "p<w>1",
};

describe("buildCommunicateVariables", () => {
  it("escapes html values but not text values", () => {
    const v = buildCommunicateVariables(baseEvent, "Ana <b>&\"");
    expect(v.html.nome).toBe("Ana &lt;b&gt;&amp;&quot;");
    expect(v.html.evento).toBe("Workshop &lt;b&gt;&amp;&quot;");
    expect(v.text.nome).toBe("Ana <b>&\"");
    expect(v.text.evento).toBe("Workshop <b>&\"");
  });

  it("formats data and horario in America/Sao_Paulo across the UTC boundary", () => {
    const v = buildCommunicateVariables(baseEvent, "Ana");
    expect(v.html.data).toBe("02/12/2026");
    expect(v.html.horario).toBe("22:30");
    expect(v.text.horario).toBe("22:30");
  });

  it("returns empty data/horario for an invalid date", () => {
    const v = buildCommunicateVariables({ ...baseEvent, date: new Date("nope") }, "Ana");
    expect(v.html.data).toBe("");
    expect(v.html.horario).toBe("");
  });

  it("local: presencial location vs Online", () => {
    expect(buildCommunicateVariables(baseEvent, "A").html.local).toBe("Av. Paulista, 1000");
    expect(buildCommunicateVariables(onlineEvent, "A").html.local).toBe("Online");
  });

  it("link_acesso: empty on presencial, link + password on online", () => {
    const p = buildCommunicateVariables(baseEvent, "A");
    expect(p.html.link_acesso).toBe("");
    expect(p.text.link_acesso).toBe("");

    const o = buildCommunicateVariables(onlineEvent, "A");
    expect(o.html.link_acesso).toBe(
      '<a href="https://meet.example.test/room?a=1&amp;b=2">https://meet.example.test/room?a=1&amp;b=2</a><br>Senha: p&lt;w&gt;1',
    );
    expect(o.text.link_acesso).toBe("https://meet.example.test/room?a=1&b=2 (senha: p<w>1)");

    const np = buildCommunicateVariables({ ...onlineEvent, meetingPassword: "  " }, "A");
    expect(np.html.link_acesso).not.toContain("Senha");
    expect(np.text.link_acesso).toBe("https://meet.example.test/room?a=1&b=2");
  });
});

describe("renderCommunicateDraft", () => {
  it("renders subject with text vars and body with html vars", () => {
    const r = renderCommunicateDraft({
      event: onlineEvent,
      subject: "Lembrete {evento} {link_acesso}",
      body: "<p>Oi {nome}: {link_acesso}</p>",
      recipientName: "Ana & Bo",
    });
    expect(r.subject).toBe(
      "Lembrete Webinar https://meet.example.test/room?a=1&b=2 (senha: p<w>1)",
    );
    expect(r.subject).not.toContain("<a");
    expect(r.html).toContain("Ana &amp; Bo");
    expect(r.html).toContain('<a href="https://meet.example.test/room?a=1&amp;b=2">');
    expect(r.text).toContain("Oi Ana & Bo");
  });

  it("uses the default subject when empty", () => {
    const r = renderCommunicateDraft({
      event: baseEvent,
      subject: "  ",
      body: "<p>x</p>",
      recipientName: "A",
    });
    expect(r.subject).toBe("Comunicado — CDPI Pass");
  });

  it("escapes the subject inside <title>", () => {
    const r = buildCommunicateEmail("<p>x</p>", "A <b> & C");
    expect(r.subject).toBe("A <b> & C");
    expect(r.html).toContain("<title>A &lt;b&gt; &amp; C</title>");
  });

  it("worker path (renderCommunicateMessage + shell) equals the preview render", () => {
    const input = {
      event: onlineEvent,
      subject: "{evento} {horario}",
      body: "<p>{nome} {data} {local} {link_acesso}</p>",
      recipientName: "Ana <x>",
    };
    const m = renderCommunicateMessage(input);
    expect(buildCommunicateEmail(m.messageBoxHtml, m.subject)).toEqual(renderCommunicateDraft(input));
  });

  it("is deterministic: same input renders the same output (preview == send)", () => {
    const input = {
      event: onlineEvent,
      subject: "{evento}",
      body: "<p>{nome} {data} {horario} {local} {link_acesso}</p>",
      recipientName: "Ana",
    };
    expect(renderCommunicateDraft(input)).toEqual(renderCommunicateDraft({ ...input }));
  });
});

describe("communicateSendError", () => {
  it("allows templates without the access link", () => {
    expect(communicateSendError({ modality: "presencial", mode: "unredeemed_only", subject: "a", body: "b" })).toBeNull();
  });
  it("rejects on presencial", () => {
    expect(communicateSendError({ modality: "presencial", subject: "", body: "{link_acesso}" })).toMatch(/online/);
  });
  it("online: only participants mode", () => {
    expect(communicateSendError({ modality: "online", mode: "participants", subject: "", body: "{link_acesso}" })).toBeNull();
    expect(communicateSendError({ modality: "online", subject: "", body: "{link_acesso}" })).toBeNull();
    expect(communicateSendError({ modality: "online", mode: "participants_and_unredeemed", subject: "", body: "{link_acesso}" })).toMatch(/Participantes/);
  });
});

describe("renderCommunicateMessage hardening (review findings)", () => {
  it("does not leak the meeting link through a name or title containing {link_acesso}", () => {
    const m = renderCommunicateMessage({
      event: { ...onlineEvent, title: "Aula {link_acesso}" },
      subject: "Oi {nome} — {evento}",
      body: "<p>Olá {nome}, {evento}</p>",
      recipientName: "{link_acesso}",
    });
    expect(m.messageBoxHtml).not.toContain("meet.example.test");
    expect(m.subject ?? "").not.toContain("meet.example.test");
    expect(m.messageBoxHtml).toContain("Olá {link_acesso}, Aula {link_acesso}");
  });

  it("collapses line breaks in the rendered subject", () => {
    const m = renderCommunicateMessage({
      event: onlineEvent,
      subject: "Lembrete {nome}",
      body: "<p>x</p>",
      recipientName: "Ana\r\nBcc: x@y.test",
    });
    expect(m.subject).toBe("Lembrete Ana Bcc: x@y.test");
  });

  it("links the meeting URL only when it is http(s)", () => {
    const v = buildCommunicateVariables({ ...onlineEvent, meetingUrl: "javascript:alert(1)" }, "A");
    expect(v.html.link_acesso).not.toContain("<a");
    expect(v.html.link_acesso).toContain("javascript:alert(1)");
  });
});
