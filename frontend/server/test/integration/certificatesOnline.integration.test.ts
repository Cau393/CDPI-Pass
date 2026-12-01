/**
 * Online-event certificates: eligible once the order is paid and the event day
 * has ended in America/Sao_Paulo (no QR check-in). Presencial still needs check-in.
 *
 * Boots the real Express app against a throwaway PostgreSQL. Skipped unless
 * VERIFY_DATABASE_URL is set (see `scripts/run-integration-tests.sh`).
 *
 * NEVER point VERIFY_DATABASE_URL at Neon (staging or production).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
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

const CERT_URL = "https://test-bucket.s3.sa-east-1.amazonaws.com/certificates/fixed.pdf";

vi.mock("../../db", async () => {
  const { Pool: PgPool } = await import("pg");
  const { drizzle } = await import("drizzle-orm/node-postgres");
  const schema = await import("@shared/schema");
  const pool = new PgPool({ connectionString: process.env.DATABASE_URL });
  return { pool, db: drizzle(pool, { schema }) };
});

vi.mock("../../services/certificateLambdaService", () => ({
  invokeGenerateCertificatePdf: vi.fn(async () => CERT_URL),
}));

vi.mock("../../utils/presignedUrl", () => ({
  toPresignedUrl: vi.fn(async (url: string | null) => url),
}));

vi.mock("../../services/emailService", () => ({
  emailService: {
    sendTicketEmail: vi.fn(async () => true),
    sendOnlineEventEmail: vi.fn(async () => true),
    sendCardPaymentLinkEmail: vi.fn(async () => true),
    sendEmail: vi.fn(async () => true),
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

async function createEvent(opts: {
  modality: "online" | "presencial";
  date: Date;
}): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO events (
       id, title, description, date, location, price, is_active, nps_type,
       is_free, sales_closed, max_attendees, current_attendees,
       modality, meeting_url, certificate_template_url
     ) VALUES ($1,$2,$3,$4,$5,'0.00',true,'cdpi_event',true,false,null,0,$6,$7,$8)`,
    [
      id,
      `[TEST] Cert ${opts.modality} ${id.slice(0, 8)}`,
      "<p>Evento de teste</p>",
      opts.date,
      opts.modality === "online" ? "Zoom" : "Sao Paulo",
      opts.modality,
      opts.modality === "online" ? "https://meet.example.test/room" : null,
      "https://test-bucket.s3.sa-east-1.amazonaws.com/certificate-templates/t.docx",
    ],
  );
  createdEventIds.push(id);
  return id;
}

async function createUser(): Promise<{ id: string; token: string; email: string }> {
  const id = randomUUID();
  const email = `cert-${id}@example.test`;
  await pool.query(
    `INSERT INTO users (id, email, email_verified, password, name, cpf, phone, birth_date, address, occupation, partner_company, area_of_activity, is_admin)
     VALUES ($1,$2,true,'x',$3,$4,'5511988888888',$5,'Rua de teste, 123','Nao aplicavel','Nao aplicavel','Nao aplicavel',false)`,
    [id, email, "Participante Cert", makeCpf(), new Date("1990-01-01")],
  );
  createdUserIds.push(id);
  return { id, token: jwt.sign({ userId: id }, JWT_SECRET), email };
}

async function createOrder(opts: {
  userId: string;
  eventId: string;
  status: "paid" | "pending";
  qrCodeUsed: boolean;
}) {
  await pool.query(
    `INSERT INTO orders (id, user_id, event_id, cpf, status, payment_method, amount, qr_code_used)
     VALUES ($1,$2,$3,$4,$5,'free','0.00',$6)`,
    [randomUUID(), opts.userId, opts.eventId, makeCpf(), opts.status, opts.qrCodeUsed],
  );
}

function generateBody(eventId: string, email: string) {
  return {
    npsType: "cdpi_event",
    eventId,
    answers: {
      name: "Participante Cert",
      email,
      phone: "11988888888",
      workshopFeeling: "Foi incrível!",
      themesRelevant: "Sim",
      instructorsDidactics: "Excelente",
      highlight: "Tudo ótimo",
      careerValue: "Com certeza",
      wouldAttendAgain: "Sim, com certeza",
      supportRating: "Excelente, sempre por perto",
      supportOtherText: "",
      messageToTeam: "",
      privacyConsent: true,
    },
  };
}

const DAY = 86_400_000;

async function listedEventIds(token: string): Promise<string[]> {
  const res = await api("GET", "/api/users/me/certificates", { token });
  expect(res.status).toBe(200);
  return res.body.data.map((r: { eventId: string }) => r.eventId);
}

describe.skipIf(!enabled)("certificate eligibility for online events (real routes + real DB)", () => {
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

  afterAll(async () => {
    if (createdUserIds.length) {
      await pool.query(`DELETE FROM nps_cdpi_event_responses WHERE user_id = ANY($1)`, [createdUserIds]);
      await pool.query(`DELETE FROM certificates WHERE user_id = ANY($1)`, [createdUserIds]);
      await pool.query(`DELETE FROM orders WHERE user_id = ANY($1)`, [createdUserIds]);
      await pool.query(`DELETE FROM users WHERE id = ANY($1)`, [createdUserIds]);
    }
    if (createdEventIds.length) {
      await pool.query(`DELETE FROM orders WHERE event_id = ANY($1)`, [createdEventIds]);
      await pool.query(`DELETE FROM events WHERE id = ANY($1)`, [createdEventIds]);
    }
    await pool.end();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("a: online event 2 days ago, paid, no check-in: listed and generate returns 201", async () => {
    const eventId = await createEvent({ modality: "online", date: new Date(Date.now() - 2 * DAY) });
    const user = await createUser();
    await createOrder({ userId: user.id, eventId, status: "paid", qrCodeUsed: false });

    expect(await listedEventIds(user.token)).toContain(eventId);

    const gen = await api("POST", "/api/certificates/generate", {
      token: user.token,
      body: generateBody(eventId, user.email),
    });
    expect(gen.status).toBe(201);
    expect(gen.body.certificateUrl).toBe(CERT_URL);
  });

  it("b: online event 2 hours ahead, paid: not listed, generate 400", async () => {
    const eventId = await createEvent({ modality: "online", date: new Date(Date.now() + 2 * 3600_000) });
    const user = await createUser();
    await createOrder({ userId: user.id, eventId, status: "paid", qrCodeUsed: false });

    expect(await listedEventIds(user.token)).not.toContain(eventId);
    const gen = await api("POST", "/api/certificates/generate", {
      token: user.token,
      body: generateBody(eventId, user.email),
    });
    expect(gen.status).toBe(400);
  });

  it("c: online event 2 days ago, order pending: not listed, generate 400", async () => {
    const eventId = await createEvent({ modality: "online", date: new Date(Date.now() - 2 * DAY) });
    const user = await createUser();
    await createOrder({ userId: user.id, eventId, status: "pending", qrCodeUsed: false });

    expect(await listedEventIds(user.token)).not.toContain(eventId);
    const gen = await api("POST", "/api/certificates/generate", {
      token: user.token,
      body: generateBody(eventId, user.email),
    });
    expect(gen.status).toBe(400);
  });

  it("d: presencial event 2 days ago, paid, not checked in: not listed, generate 400", async () => {
    const eventId = await createEvent({ modality: "presencial", date: new Date(Date.now() - 2 * DAY) });
    const user = await createUser();
    await createOrder({ userId: user.id, eventId, status: "paid", qrCodeUsed: false });

    expect(await listedEventIds(user.token)).not.toContain(eventId);
    const gen = await api("POST", "/api/certificates/generate", {
      token: user.token,
      body: generateBody(eventId, user.email),
    });
    expect(gen.status).toBe(400);
  });

  it("e: presencial event 2 days ago, paid, checked in: listed (regression)", async () => {
    const eventId = await createEvent({ modality: "presencial", date: new Date(Date.now() - 2 * DAY) });
    const user = await createUser();
    await createOrder({ userId: user.id, eventId, status: "paid", qrCodeUsed: true });

    expect(await listedEventIds(user.token)).toContain(eventId);
  });
});
