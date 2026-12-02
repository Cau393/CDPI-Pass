/**
 * POST /api/admin/certificates/preview against the REAL Express routes and a REAL PostgreSQL.
 * Skipped unless VERIFY_DATABASE_URL is set. The certificate Lambda and S3 signing are mocked.
 *
 * NEVER point VERIFY_DATABASE_URL at Neon (staging or production): this test writes and deletes rows.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import express from "express";
import type { Server } from "http";
import jwt from "jsonwebtoken";
import { Pool } from "pg";
import { randomUUID } from "crypto";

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
    sendVerificationEmail: vi.fn(async () => true),
  },
}));

vi.mock("../../services/asaasService", () => ({
  asaasService: { createPayment: vi.fn(), cancelPayment: vi.fn(), getPayment: vi.fn() },
}));

vi.mock("../../services/s3Service", () => ({
  s3Service: { uploadBuffer: vi.fn(), uploadQRCode: vi.fn() },
}));

const invokeMock = vi.fn();
vi.mock("../../services/certificateLambdaService", async () => {
  const actual = await vi.importActual<typeof import("../../services/certificateLambdaService")>(
    "../../services/certificateLambdaService",
  );
  return { ...actual, invokeGenerateCertificatePdf: (...a: unknown[]) => invokeMock(...a) };
});

const presignMock = vi.fn(async (u: string): Promise<string | null> => `${u}?signed=1`);
vi.mock("../../utils/presignedUrl", () => ({
  toPresignedUrl: (u: string) => presignMock(u),
}));

let server: Server;
let baseUrl: string;
let pool: Pool;

const createdEventIds: string[] = [];
const createdUserIds: string[] = [];

async function post(path: string, token: string | undefined, body: unknown) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
  const text = await res.text();
  let parsed: any = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed };
}

const PREVIEW = "/api/admin/certificates/preview";

async function createEvent(template: string | null): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO events (id, title, description, date, location, price, is_active, nps_type, is_free, modality, registration_form, current_attendees, certificate_template_url)
     VALUES ($1,$2,'<p>Teste</p>',$3,'Local de teste','100.00',true,'cdpi_event',false,'presencial','[]'::jsonb,0,$4)`,
    [id, `[TEST] Preview ${id.slice(0, 8)}`, new Date(Date.now() + 7 * 86400_000), template],
  );
  createdEventIds.push(id);
  return id;
}

async function createUser(opts: { isAdmin: boolean; name?: string }) {
  const id = randomUUID();
  // Random CPF per user: a fixed fixture CPF broke parallel CI before.
  const digits = Array.from({ length: 11 }, () => Math.floor(Math.random() * 10)).join("");
  const cpf = `${digits.slice(0, 3)}.${digits.slice(3, 6)}.${digits.slice(6, 9)}-${digits.slice(9)}`;
  await pool.query(
    `INSERT INTO users (id, email, email_verified, password, name, cpf, phone, birth_date, address, occupation, partner_company, area_of_activity, is_admin)
     VALUES ($1,$2,true,'x',$3,$4,'5511999999999',$5,'Rua de teste, 123','Nao aplicavel','Nao aplicavel','Nao aplicavel',$6)`,
    [id, `prev-${id.slice(0, 8)}-${randomUUID().slice(0, 4)}@example.test`, opts.name ?? "Admin Preview", cpf, new Date("1990-01-01"), opts.isAdmin],
  );
  createdUserIds.push(id);
  return { id, token: jwt.sign({ userId: id }, JWT_SECRET) };
}

/**
 * Rows a preview could write: only for this admin or this event. Whole-table
 * counts flaked in CI, because other integration files insert certificates
 * and NPS responses in parallel (PR #36 run: certs 5 → 6, nps_event 4 → 5).
 */
async function counts(userId: string, eventId: string) {
  const { rows } = await pool.query(
    `SELECT (SELECT count(*)::int FROM certificates WHERE user_id = $1 OR event_id = $2) AS certs,
            (SELECT count(*)::int FROM nps_cdpi_event_responses WHERE user_id = $1 OR event_id = $2) AS nps_event,
            (SELECT count(*)::int FROM nps_cdpi_apoiando_responses WHERE user_id = $1 OR event_id = $2) AS nps_apoiando`,
    [userId, eventId],
  );
  return rows[0];
}

describe.skipIf(!enabled)("admin certificate preview (real route + real DB)", () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: VERIFY_URL });
    const { registerRoutes } = await import("../../routes");
    const app = express();
    app.set("trust proxy", 1);
    app.use(express.json());
    server = await registerRoutes(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no port");
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }, 60_000);

  beforeEach(() => {
    invokeMock.mockReset();
    presignMock.mockImplementation(async (u: string) => `${u}?signed=1`);
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM certificates WHERE event_id = ANY($1)`, [createdEventIds]);
    await pool.query(`DELETE FROM events WHERE id = ANY($1)`, [createdEventIds]);
    await pool.query(`DELETE FROM users WHERE id = ANY($1)`, [createdUserIds]);
    await pool.end();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("rejects a non-admin with 403", async () => {
    const user = await createUser({ isAdmin: false });
    const eventId = await createEvent("https://s3.test/t.docx");
    const res = await post(PREVIEW, user.token, { eventId });
    expect(res.status).toBe(403);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("rejects an invalid body with 400", async () => {
    const admin = await createUser({ isAdmin: true });
    expect((await post(PREVIEW, admin.token, { eventId: "not-a-uuid" })).status).toBe(400);
    expect((await post(PREVIEW, admin.token, {})).status).toBe(400);
  });

  it("returns 404 for an unknown event", async () => {
    const admin = await createUser({ isAdmin: true });
    const res = await post(PREVIEW, admin.token, { eventId: randomUUID() });
    expect(res.status).toBe(404);
  });

  it("returns 400 for an event without a certificate template", async () => {
    const admin = await createUser({ isAdmin: true });
    const noTemplate = await createEvent(null);
    const blank = await createEvent("   ");
    for (const eventId of [noTemplate, blank]) {
      const res = await post(PREVIEW, admin.token, { eventId });
      expect(res.status).toBe(400);
      expect(res.body.message).toBe("Evento sem template de certificado");
    }
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("returns 400 when the admin has no name on the profile", async () => {
    const admin = await createUser({ isAdmin: true, name: "   " });
    const eventId = await createEvent("https://s3.test/t.docx");
    const res = await post(PREVIEW, admin.token, { eventId });
    expect(res.status).toBe(400);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("returns 409 and does not call the Lambda when the admin already has a certificate for the event", async () => {
    const admin = await createUser({ isAdmin: true });
    const eventId = await createEvent("https://s3.test/t.docx");
    await pool.query(
      `INSERT INTO certificates (user_id, event_id, certificate_url, full_name) VALUES ($1,$2,'https://s3.test/real.pdf','Admin Preview')`,
      [admin.id, eventId],
    );
    const res = await post(PREVIEW, admin.token, { eventId });
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/certificado/i);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("happy path: returns the signed URL and writes nothing", async () => {
    const admin = await createUser({ isAdmin: true, name: "Maria Admin Silva" });
    const eventId = await createEvent("https://s3.test/t.docx");
    invokeMock.mockResolvedValue("https://s3.test/certificates/x.pdf");
    const before = await counts(admin.id, eventId);
    const { rows: userBefore } = await pool.query(`SELECT name, phone, updated_at FROM users WHERE id = $1`, [admin.id]);

    const res = await post(PREVIEW, admin.token, { eventId });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ certificateUrl: "https://s3.test/certificates/x.pdf?signed=1" });
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        templateS3Url: "https://s3.test/t.docx",
        nomeCompleto: "Maria Admin Silva",
        userId: admin.id,
        eventId,
        outputBucket: "test-bucket",
      }),
    );
    expect(await counts(admin.id, eventId)).toEqual(before);
    const { rows: userAfter } = await pool.query(`SELECT name, phone, updated_at FROM users WHERE id = $1`, [admin.id]);
    expect(userAfter[0]).toEqual(userBefore[0]);
  });

  it("maps an AccessDeniedException from the Lambda to 503", async () => {
    const admin = await createUser({ isAdmin: true });
    const eventId = await createEvent("https://s3.test/t.docx");
    invokeMock.mockRejectedValue(Object.assign(new Error("denied"), { name: "AccessDeniedException" }));
    const res = await post(PREVIEW, admin.token, { eventId });
    expect(res.status).toBe(503);
    expect(res.body.error).toBe("PDF generation failed");
  });

  it("is not blocked by another user's certificate for the same event", async () => {
    const admin = await createUser({ isAdmin: true });
    const other = await createUser({ isAdmin: false });
    const eventId = await createEvent("https://s3.test/t.docx");
    await pool.query(
      `INSERT INTO certificates (user_id, event_id, certificate_url, full_name) VALUES ($1,$2,'https://s3.test/other.pdf','Outra Pessoa')`,
      [other.id, eventId],
    );
    invokeMock.mockResolvedValue("https://s3.test/certificates/y.pdf");
    const res = await post(PREVIEW, admin.token, { eventId });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });

  it("returns 500 when AWS_S3_BUCKET_NAME is missing", async () => {
    const admin = await createUser({ isAdmin: true });
    const eventId = await createEvent("https://s3.test/t.docx");
    const saved = process.env.AWS_S3_BUCKET_NAME;
    delete process.env.AWS_S3_BUCKET_NAME;
    try {
      const res = await post(PREVIEW, admin.token, { eventId });
      expect(res.status).toBe(500);
      expect(invokeMock).not.toHaveBeenCalled();
    } finally {
      process.env.AWS_S3_BUCKET_NAME = saved;
    }
  });

  it("returns 502 instead of the raw private URL when signing fails", async () => {
    const admin = await createUser({ isAdmin: true });
    const eventId = await createEvent("https://s3.test/t.docx");
    invokeMock.mockResolvedValue("https://s3.test/certificates/z.pdf");
    presignMock.mockResolvedValue(null);
    const res = await post(PREVIEW, admin.token, { eventId });
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ message: "Falha ao assinar o link do certificado" });
  });
});
