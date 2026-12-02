/**
 * Comunicado (event reminder): audience (courtesy attendees, free + paid orders),
 * preview / test-send routes and the {link_acesso} send guard.
 *
 * Boots the real Express app against a throwaway PostgreSQL. Skipped unless
 * VERIFY_DATABASE_URL is set (see `scripts/run-integration-tests.sh`).
 *
 * NEVER point VERIFY_DATABASE_URL at Neon (staging or production).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import express from "express";
import type { Server } from "http";
import jwt from "jsonwebtoken";
import { Pool } from "pg";
import { randomUUID, randomInt } from "crypto";

const VERIFY_URL = process.env.VERIFY_DATABASE_URL;
const enabled = Boolean(VERIFY_URL);

if (enabled && /neon\.tech|amazonaws\.com/i.test(VERIFY_URL!)) {
  throw new Error("VERIFY_DATABASE_URL points at a managed database. Use a throwaway local one.");
}

const JWT_SECRET = "integration-test-secret";
process.env.JWT_SECRET = JWT_SECRET;
process.env.DATABASE_URL = VERIFY_URL ?? "postgresql://unused";
process.env.ASAAS_API_KEY = "test-key-not-used";
process.env.AWS_S3_BUCKET_NAME = "test-bucket";

const mocks = vi.hoisted(() => ({
  sendCommunicateEmail: vi.fn(async (..._args: unknown[]) => true),
}));

vi.mock("../../db", async () => {
  const { Pool: PgPool } = await import("pg");
  const { drizzle } = await import("drizzle-orm/node-postgres");
  const schema = await import("@shared/schema");
  const pool = new PgPool({ connectionString: process.env.DATABASE_URL });
  return { pool, db: drizzle(pool, { schema }) };
});

vi.mock("../../services/emailService", () => ({
  emailService: {
    sendTicketEmail: vi.fn(async () => true),
    sendOnlineEventEmail: vi.fn(async () => true),
    sendCardPaymentLinkEmail: vi.fn(async () => true),
    sendEmail: vi.fn(async () => true),
    sendCommunicateEmail: mocks.sendCommunicateEmail,
  },
}));

vi.mock("../../services/asaasService", () => ({
  asaasService: {
    createPayment: vi.fn(async () => ({ id: `pay_${randomUUID()}`, status: "PENDING", value: 0 })),
    cancelPayment: vi.fn(async () => ({})),
    getPayment: vi.fn(async () => ({})),
  },
}));

vi.mock("../../services/s3Service", () => ({
  s3Service: {
    uploadBuffer: vi.fn(async () => "https://s3.test/object.png"),
    uploadQRCode: vi.fn(async () => "https://s3.test/qr.png"),
  },
}));

let server: Server;
let baseUrl: string;
let pool: Pool;

const createdEventIds: string[] = [];
const createdUserIds: string[] = [];
const createdAttendeeIds: string[] = [];

function makeCpf(): string {
  const base = Array.from({ length: 9 }, () => randomInt(0, 10));
  if (new Set(base).size === 1) base[0] = (base[0] + 1) % 10;
  const check = (digits: number[]) => {
    const factor = digits.length + 1;
    const sum = digits.reduce((acc, digit, i) => acc + digit * (factor - i), 0);
    const rest = (sum * 10) % 11;
    return rest === 10 ? 0 : rest;
  };
  const d1 = check(base);
  const d2 = check([...base, d1]);
  const all = [...base, d1, d2].join("");
  return `${all.slice(0, 3)}.${all.slice(3, 6)}.${all.slice(6, 9)}-${all.slice(9)}`;
}

async function api(
  method: string,
  path: string,
  opts: { token?: string; body?: unknown } = {},
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body };
}

async function createEvent(modality: "online" | "presencial"): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO events (
       id, title, description, date, location, price, is_active, nps_type,
       is_free, sales_closed, max_attendees, current_attendees,
       modality, meeting_url, meeting_password
     ) VALUES ($1,$2,$3,$4,$5,'0.00',true,'cdpi_event',true,false,null,0,$6,$7,$8)`,
    [
      id,
      `[TEST] Comm ${modality} ${id.slice(0, 8)}`,
      "<p>Evento de teste</p>",
      "2026-12-03T01:30:00.000Z",
      modality === "online" ? "Zoom" : "Sao Paulo",
      modality,
      modality === "online" ? "https://meet.example.test/comm-room" : null,
      modality === "online" ? "s3nha" : null,
    ],
  );
  createdEventIds.push(id);
  return id;
}

async function createUser(opts: { admin?: boolean; name?: string; email?: string } = {}) {
  const id = randomUUID();
  const email = opts.email ?? `comm-${id}@example.test`;
  await pool.query(
    `INSERT INTO users (id, email, email_verified, password, name, cpf, phone, birth_date, address, occupation, partner_company, area_of_activity, is_admin)
     VALUES ($1,$2,true,'x',$3,$4,'5511988888888',$5,'Rua de teste, 123','Nao aplicavel','Nao aplicavel','Nao aplicavel',$6)`,
    [id, email, opts.name ?? "Conta Comm", makeCpf(), new Date("1990-01-01"), opts.admin ?? false],
  );
  createdUserIds.push(id);
  return { id, token: jwt.sign({ userId: id }, JWT_SECRET), email };
}

async function createAttendee(email: string, name: string, eventTitle: string): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO courtesy_attendees (id, name, email, cpf, is_foreigner, phone, event_title)
     VALUES ($1,$2,$3,$4,false,'5511977777777',$5)`,
    [id, name, email, makeCpf(), eventTitle],
  );
  createdAttendeeIds.push(id);
  return id;
}

async function createOrder(opts: {
  userId: string;
  eventId: string;
  status: "paid" | "pending" | "cancelled";
  amount?: string;
  paymentMethod?: "free" | "courtesy" | "pix";
  courtesyAttendeeId?: string;
}) {
  await pool.query(
    `INSERT INTO orders (id, user_id, event_id, cpf, status, payment_method, amount, courtesy_attendee_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      randomUUID(),
      opts.userId,
      opts.eventId,
      makeCpf(),
      opts.status,
      opts.paymentMethod ?? "free",
      opts.amount ?? "0.00",
      opts.courtesyAttendeeId ?? null,
    ],
  );
}

async function saveTemplate(eventId: string, subject: string, body: string) {
  await pool.query(
    `INSERT INTO communicate_templates (event_id, subject, body) VALUES ($1,$2,$3)
     ON CONFLICT (event_id) DO UPDATE SET subject = $2, body = $3`,
    [eventId, subject, body],
  );
}

describe.skipIf(!enabled)("Comunicado: audience, preview, test-send, send guard (real routes + real DB)", () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: VERIFY_URL });
    const { registerRoutes } = await import("../../routes");
    const app = express();
    app.use(express.json());
    server = await registerRoutes(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no port");
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }, 60_000);

  beforeEach(() => {
    mocks.sendCommunicateEmail.mockClear();
  });

  afterAll(async () => {
    if (createdEventIds.length) {
      await pool.query(`DELETE FROM communicate_jobs WHERE event_id = ANY($1)`, [createdEventIds]);
      await pool.query(`DELETE FROM orders WHERE event_id = ANY($1)`, [createdEventIds]);
      await pool.query(`DELETE FROM events WHERE id = ANY($1)`, [createdEventIds]);
    }
    if (createdAttendeeIds.length) {
      await pool.query(`DELETE FROM courtesy_attendees WHERE id = ANY($1)`, [createdAttendeeIds]);
    }
    if (createdUserIds.length) {
      await pool.query(`DELETE FROM communicate_jobs WHERE created_by = ANY($1)`, [createdUserIds]);
      await pool.query(`DELETE FROM users WHERE id = ANY($1)`, [createdUserIds]);
    }
    await pool.end();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("participants: courtesy attendee with a different e-mail, paid + free orders; excludes cancelled/pending", async () => {
    const eventId = await createEvent("presencial");
    const redeemer = await createUser({ name: "Redeemer Comm" });
    const attendeeEmail = `comm-attendee-${randomUUID()}@example.test`;
    const attendeeId = await createAttendee(attendeeEmail, "Convidada Comm", "ev");
    await createOrder({ userId: redeemer.id, eventId, status: "paid", paymentMethod: "courtesy", courtesyAttendeeId: attendeeId });

    const paidUser = await createUser({ name: "Pago Comm" });
    await createOrder({ userId: paidUser.id, eventId, status: "paid", paymentMethod: "pix", amount: "150.00" });
    const freeUser = await createUser({ name: "Gratis Comm" });
    await createOrder({ userId: freeUser.id, eventId, status: "paid", paymentMethod: "free", amount: "0.00" });
    const cancelled = await createUser({ name: "Cancelado Comm" });
    await createOrder({ userId: cancelled.id, eventId, status: "cancelled" });
    const pending = await createUser({ name: "Pendente Comm" });
    await createOrder({ userId: pending.id, eventId, status: "pending" });

    const { storage } = await import("../../storage");
    const list = await storage.listCommunicateParticipantRecipients(eventId);
    const emails = list.map((r) => r.email);

    expect(emails).toContain(attendeeEmail);
    expect(emails).not.toContain(redeemer.email);
    expect(list.find((r) => r.email === attendeeEmail)?.name).toBe("Convidada Comm");
    expect(emails).toContain(paidUser.email);
    expect(emails).toContain(freeUser.email);
    expect(emails).not.toContain(cancelled.email);
    expect(emails).not.toContain(pending.email);
    expect(list).toHaveLength(3);
  });

  it("preview: 403 for a non-admin", async () => {
    const eventId = await createEvent("presencial");
    const user = await createUser();
    const res = await api("POST", `/api/admin/events/${eventId}/communicate-preview`, {
      token: user.token,
      body: { subject: "x", body: "<p>x</p>" },
    });
    expect(res.status).toBe(403);
  });

  it("preview: 400 for an oversized body", async () => {
    const eventId = await createEvent("presencial");
    const admin = await createUser({ admin: true });
    const res = await api("POST", `/api/admin/events/${eventId}/communicate-preview`, {
      token: admin.token,
      body: { subject: "x", body: "a".repeat(50_001) },
    });
    expect(res.status).toBe(400);
  });

  it("preview: renders with the admin's name, escapes it, and never sends", async () => {
    const eventId = await createEvent("online");
    const admin = await createUser({ admin: true, name: "Admin <i>Comm</i>" });
    const res = await api("POST", `/api/admin/events/${eventId}/communicate-preview`, {
      token: admin.token,
      body: {
        subject: "Lembrete {data} {horario}",
        body: "<p>Oi {nome}. {link_acesso}</p>",
        mode: "participants",
      },
    });
    expect(res.status).toBe(200);
    expect(res.body.subject).toBe("Lembrete 02/12/2026 22:30");
    expect(res.body.html).toContain("Admin &lt;i&gt;Comm&lt;/i&gt;");
    expect(res.body.html).toContain("https://meet.example.test/comm-room");
    expect(res.body.html).toContain("Senha: s3nha");
    expect(res.body.warning).toBeNull();
    expect(mocks.sendCommunicateEmail).not.toHaveBeenCalled();
  });

  it("preview: warning when {link_acesso} is used on a presencial event", async () => {
    const eventId = await createEvent("presencial");
    const admin = await createUser({ admin: true });
    const res = await api("POST", `/api/admin/events/${eventId}/communicate-preview`, {
      token: admin.token,
      body: { subject: "", body: "<p>{link_acesso}</p>" },
    });
    expect(res.status).toBe(200);
    expect(res.body.warning).toMatch(/online/);
  });

  it("preview: warning on an online event with mode participants_and_unredeemed", async () => {
    const eventId = await createEvent("online");
    const admin = await createUser({ admin: true });
    const res = await api("POST", `/api/admin/events/${eventId}/communicate-preview`, {
      token: admin.token,
      body: { subject: "", body: "<p>{link_acesso}</p>", mode: "participants_and_unredeemed" },
    });
    expect(res.status).toBe(200);
    expect(res.body.warning).toMatch(/Participantes/);
  });

  it("send: 422 when the saved template uses {link_acesso} with mode unredeemed_only; 202 with participants", async () => {
    const eventId = await createEvent("online");
    const admin = await createUser({ admin: true });
    await saveTemplate(eventId, "Lembrete", "<p>{link_acesso}</p>");

    const bad = await fetch(`${baseUrl}/api/admin/events/${eventId}/communicate-send`, {
      method: "POST",
      headers: { Authorization: `Bearer ${admin.token}` },
      body: (() => {
        const f = new FormData();
        f.set("recipientMode", "unredeemed_only");
        return f;
      })(),
    });
    expect(bad.status).toBe(422);
    expect(((await bad.json()) as any).message).toMatch(/Participantes/);

    const good = await fetch(`${baseUrl}/api/admin/events/${eventId}/communicate-send`, {
      method: "POST",
      headers: { Authorization: `Bearer ${admin.token}` },
      body: (() => {
        const f = new FormData();
        f.set("recipientMode", "participants");
        return f;
      })(),
    });
    expect(good.status).toBe(202);
  });

  it("test-send: delivers only to the admin and returns sentTo; 422 on guard / empty body; 502 on failure", async () => {
    const eventId = await createEvent("presencial");
    const admin = await createUser({ admin: true, name: "Admin Teste" });

    const ok = await api("POST", `/api/admin/events/${eventId}/communicate-test-send`, {
      token: admin.token,
      body: { subject: "Oi {nome}", body: "<p>{local} às {horario}</p>" },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.sentTo).toBe(admin.email);
    expect(mocks.sendCommunicateEmail).toHaveBeenCalledTimes(1);
    const [to, html, subject] = mocks.sendCommunicateEmail.mock.calls[0] as [string, string, string];
    expect(to).toBe(admin.email);
    expect(html).toContain("Sao Paulo às 22:30");
    expect(subject).toBe("Oi Admin Teste");

    mocks.sendCommunicateEmail.mockClear();
    const guard = await api("POST", `/api/admin/events/${eventId}/communicate-test-send`, {
      token: admin.token,
      body: { subject: "", body: "<p>{link_acesso}</p>" },
    });
    expect(guard.status).toBe(422);
    const empty = await api("POST", `/api/admin/events/${eventId}/communicate-test-send`, {
      token: admin.token,
      body: { subject: "", body: "" },
    });
    expect(empty.status).toBe(422);
    expect(mocks.sendCommunicateEmail).not.toHaveBeenCalled();

    mocks.sendCommunicateEmail.mockResolvedValueOnce(false);
    const fail = await api("POST", `/api/admin/events/${eventId}/communicate-test-send`, {
      token: admin.token,
      body: { subject: "", body: "<p>x</p>" },
    });
    expect(fail.status).toBe(502);
    expect(fail.body.message).toBe("Não foi possível enviar o e-mail de teste.");
  });
});
