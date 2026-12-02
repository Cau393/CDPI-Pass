import rateLimit from 'express-rate-limit';
import type { Express, Response } from "express";
import { createServer, type Server } from "http";
import { randomUUID } from "crypto";
import { storage } from "./storage";
import { db } from "./db";
import { z } from "zod";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  lt,
  ne,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { 
  registerUserSchema,
  loginSchema, 
  insertOrderSchema,
  courtesyRedemptionSchema,
  onlineCourtesyRedemptionSchema,
  type User,
  type Event,
  events,
  orders,
  certificates,
  users,
  courtesyLinks,
  courtesyAttendees,
  npsCdpiEventResponses,
  npsCdpiApoiandoResponses,
  communicateRecipientModes,
  type CommunicateRecipientMode,
} from "@shared/schema";
import { courtesyEntryUrl } from "./utils/courtesyEntryUrl";
import { validateEmail } from "./utils/validation";
import { resolveRegisterIdentity, normalizeForeignDocument } from "./utils/registerIdentity";
import {
  isUsersEmailUniqueViolation,
} from "./utils/usersEmailUnique";
import { certificateReleaseCutoff, parseBrazilEventLocalDateTime } from "./utils/eventDateTime";
import { sanitizeCourtesyTemplateHtml } from "./utils/courtesyTemplateSanitize";
import {
  COURTESY_LIMIT_REACHED,
  courtesyActivationBlocked,
  isCourtesyLimitReached,
  parseCourtesyLimit,
} from "./utils/courtesyRedeemLimit";
import {
  parseRegistrationFormField,
  resolveRegistrationAnswers,
  withLegacyProfileAnswers,
  mergeLegacyIntoProfile,
  participantAnswers,
  withoutBuyerAnswers,
} from "@shared/eventRegistrationForm";
import { validateEmailSubjectTemplateInput } from "./utils/emailSubjectTemplate";
import { mapCommercialSales } from "./utils/commercialSalesMapper";
import {
  buildMassSendRecipientIlikePattern,
  mapMassSendRecipientFromLink,
  mapRedemptionRowFromOrder,
} from "./utils/massSendCourtesyQueries";
import { executeOrderCancel, ASAAS_CANCEL_UNAVAILABLE_MESSAGE } from "./utils/executeOrderCancel";
import {
  checkFreeSubscriptionAllowed,
  checkPaidPurchaseAllowed,
  computeOrderTotal,
  normalizeEventPrice,
  parseBooleanField,
  salesBlockedMessage,
  salesBlockedStatus,
} from "./utils/eventSalesPolicy";
import {
  profileUpdateSchema,
  profileIdentitySchema,
  PROFILE_SENSITIVE_FIELDS,
} from "./utils/profileUpdateSchema";
import { toPresignedUrl } from "./utils/presignedUrl";
import { finalizeOrderPaidLikeWebhook } from "./utils/finalizeOrderPaidLikeWebhook";
import { findOrderForPaidAsaasPayment } from "./utils/findOrderForPaidAsaasPayment";
import { refundAndNotify } from "./utils/refundReceivedPayment";
import { enqueueEventPrintIfEnabled } from "./utils/enqueueEventPrintIfEnabled";
import {
  isOnlineEvent,
  resolveCreateModality,
  resolvePatchModality,
  toPublicEvent,
} from "./utils/eventModality";
import { sendPurchaseConfirmationEmail } from "./utils/sendPurchaseConfirmationEmail";
import {
  accessLinksForOrder,
  withOrderAccessLinks,
} from "./utils/accessLinksForOrder";
import { emailService } from "./services/emailService";
import { renderCommunicateDraft, renderCommunicateMessage } from "./utils/communicateEmail";
import { communicateSendError } from "@shared/communicateVariables";
import { asaasService } from "./services/asaasService";
import { qrCodeService } from "./services/qrCodeService";
import { s3Service } from "./services/s3Service";
import { invokeGenerateCertificatePdf, certificateLambdaErrorResponse } from "./services/certificateLambdaService";
import {
  authenticateToken,
  authenticateTokenOrGuest,
  hasPassword,
  orderIdFromAccessToken,
  passwordResetUserFromToken,
  signOrderAccessToken,
  signPasswordResetToken,
  signSessionToken,
} from "./middleware/auth";
import {
  authRateLimitMax,
  cardAttemptEmailRateLimitMax,
  cardAttemptIpRateLimitMax,
  guestCheckoutRateLimitMax,
  lookupEmailRateLimitMax,
} from "./utils/authRateLimitMax";
import { parseCardPayment } from "@shared/cardPayment";
import {
  FOREIGN_PAID_UNAVAILABLE_CODE,
  FOREIGN_PAID_UNAVAILABLE_MESSAGE,
  foreignPaidCheckoutBlocked,
} from "@shared/foreignCheckout";
import { verifyTurnstile } from "./utils/verifyTurnstile";
import { resolveCheckoutBuyer } from "./utils/checkoutBuyer";
import { ownerCanSeeOrder } from "./utils/orderVisibility";
import { myTicketsUrlFor } from "./utils/myTicketsUrl";
import { refreshOrderPayment } from "./utils/refreshOrderPayment";
import { maskEmail } from "@shared/maskEmail";
import { parseLeadTag } from "@shared/leadTag";
import { dashboardAuth } from "./utils/dashboardAuth";
import { loadOnlineEventLeadCounts } from "./utils/dashboardOnlineEvents";
import { getJwtSecret } from "./utils/requiredSecret";
import multer from 'multer';
import csv from 'csv-parser';
import { parse } from 'csv-parse/sync';
import { Readable } from 'stream';
import { toTitleCaseName } from "./utils/toTitleCaseName";
import { toPublicUser } from "./utils/publicUser";
import { registrationFormsEqual } from "./utils/registrationFormEqual";
import { decodeCsvBuffer } from "./utils/decodeCsvBuffer";
import { normalizePhoneE164 } from "./utils/normalizePhoneE164";
import { CardChargeOutcomeUnknownError, checkoutPaymentErrorResponse } from "./utils/asaasErrors";
import {
  cdpiApoiandoNpsAnswersSchema,
  cdpiEventNpsAnswersSchema,
} from "@shared/npsAnswerSchemas";
import { buildNpsInsertPayload } from "./utils/buildNpsInsertPayload";
import {
  cdpiApoiandoResponseToExportRow,
  cdpiEventResponseToExportRow,
} from "./utils/npsExportRowMappers";

const communicateRecipientModeSchema = z.enum(communicateRecipientModes);

const generateCertificateBodySchema = z.discriminatedUnion("npsType", [
  z.object({
    npsType: z.literal("cdpi_event"),
    eventId: z.string().uuid({ message: "eventId inválido" }),
    answers: cdpiEventNpsAnswersSchema,
  }),
  z.object({
    npsType: z.literal("cdpi_apoiando"),
    eventId: z.string().uuid({ message: "eventId inválido" }),
    answers: cdpiApoiandoNpsAnswersSchema,
  }),
]);

const JWT_SECRET = getJwtSecret();

interface CSVRow {
  name: string;
  email: string;
  amount_of_courtesies: string;
  event_id: string;
  [key: string]: string;
}

const EVENT_EDIT_CONFLICT = "Este evento foi alterado por outra pessoa. Recarregue a página.";

async function courtesyCapBlocksActivation(eventId: string): Promise<boolean> {
  const event = await storage.getEvent(eventId);
  if (!event) return false;
  const redeemed = await storage.countPaidCourtesyRedeems(eventId);
  return courtesyActivationBlocked(redeemed, event.courtesyLimit ?? null);
}

/**
 * Answers that do not resolve. A body without an `answers` key comes from a tab
 * still on the pre-ADR-016 bundle (new bundles always send it): the person
 * cannot fix it, so ask for a reload (409) instead of an unexplainable 400.
 */
/** A guest holds an order-access token, not the account: the order body never names the user row. */
function guestSafeOrder<T extends { userId?: unknown }>(order: T, placedAsGuest: boolean): Omit<T, "userId"> | T {
  if (!placedAsGuest) return order;
  const { userId: _userId, ...rest } = order;
  return rest;
}

function registrationAnswersFailure(res: Response, body: unknown, message: string) {
  const sentAnswers = typeof body === "object" && body !== null && "answers" in body;
  if (sentAnswers) return res.status(400).json({ message });
  return res.status(409).json({ message: "Atualize a página para concluir a inscrição", code: "reload_required" });
}

/** ADR-017: answer for a guest request whose Turnstile challenge failed. */
const TURNSTILE_FAILED_BODY = {
  code: "turnstile_failed",
  message: "Não foi possível confirmar que você não é um robô. Recarregue a página e tente novamente.",
};

/** ADR-017: a guest row has no password; these routes need one to confirm the action. */
const PASSWORD_NOT_SET_BODY = {
  code: "password_not_set",
  message: "Esta conta ainda não tem senha. Use “Esqueci minha senha” para criar uma.",
};

/** Open charges one buyer may have for one event inside the window. */
const MAX_PENDING_ORDERS = 3;
const PENDING_ORDERS_WINDOW_MS = 30 * 60 * 1000;

export async function registerRoutes(app: Express): Promise<Server> {

  // Apply rate limiting to all /api/auth routes. The default key is req.ip, the
  // address nginx saw (trust proxy 1 in index.ts), never a client-sent header (#15).
  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: authRateLimitMax(),
    standardHeaders: true,
    legacyHeaders: false,
    message: 'Too many requests from this IP, please try again after 15 minutes',
  });

  app.use('/api/auth', authLimiter);

  // Document -> masked e-mail is an enumeration surface: stricter limit than /api/auth, same
  // per-real-IP key. Registered before the route so it runs after authLimiter and before the handler.
  const lookupEmailLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: lookupEmailRateLimitMax(),
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: 'Muitas tentativas. Tente novamente em 15 minutos.' },
  });

  // ADR-017: logged-out checkout creates rows and Asaas charges for strangers. Per real IP, after
  // authenticateTokenOrGuest; a session request is skipped (it has an account to answer for).
  const guestCheckoutLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: guestCheckoutRateLimitMax(),
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req: any) => Boolean(req.user),
    message: { code: "rate_limited", message: "Muitas tentativas. Tente novamente em alguns minutos." },
  });

  // ADR-017 Stage 3: card testing guard on POST /api/orders. Every card submit counts (also the ones
  // rejected later), with or without a session; other payment methods are skipped. Mounted after
  // authenticateTokenOrGuest so req.user is known.
  const cardAttemptRateLimited = {
    windowMs: 60 * 60 * 1000,
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req: any) => req.body?.paymentMethod !== "credit_card",
    message: { code: "rate_limited", message: "Muitas tentativas. Tente novamente em alguns minutos." },
  };
  const cardAttemptIpLimiter = rateLimit({ ...cardAttemptRateLimited, max: cardAttemptIpRateLimitMax() });
  // A submit that failed Turnstile (flagged on res.locals by the route) is taken back out of the
  // per-e-mail count: otherwise anyone could lock a buyer out of card checkout without solving the
  // challenge. The IP limiter above still counts it, and declines (402) still count here.
  const cardAttemptEmailLimiter = rateLimit({
    ...cardAttemptRateLimited,
    max: cardAttemptEmailRateLimitMax(),
    skipFailedRequests: true,
    requestWasSuccessful: (_req: any, res: any) => !res.locals.cardTurnstileFailed,
    keyGenerator: (req: any) =>
      `card:${String(req.user?.email ?? req.body?.buyer?.email ?? "").trim().toLowerCase()}`,
  });

  // ADR-018: feed of the external Masterclass dashboard. Per real IP (req.ip, trust proxy 1) and
  // mounted BEFORE dashboardAuth, so guessing the token is throttled too.
  const dashboardLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: "Muitas requisições. Tente novamente em instantes." },
  });

  app.get("/api/integrations/dashboard/online-events", dashboardLimiter, dashboardAuth, async (_req, res) => {
    try {
      res.set("Cache-Control", "no-store");
      res.json({ events: await loadOnlineEventLeadCounts() });
    } catch (error) {
      console.error("GET /api/integrations/dashboard/online-events:", error);
      res.status(500).json({ message: "Erro ao carregar eventos online" });
    }
  });

  // Auth routes
  app.post("/api/auth/register", async (req, res) => {
    try {
      // A tab still running the old full-signup bundle sends the document and
      // birth date; creating a bare account from it would drop what the user typed.
      if (req.body && typeof req.body === "object" && ("cpf" in req.body || "birthDate" in req.body)) {
        return res.status(409).json({ message: "Atualize a página para concluir o cadastro" });
      }
      // ADR-016: name, e-mail, phone and password only. The document and
      // address are asked at the first inscription that needs them
      // (PUT /api/profile/identity); keys an old client still sends are stripped.
      const body = registerUserSchema.parse(req.body);

      let phone: string;
      try {
        phone = normalizePhoneE164(body.phone, "BR");
      } catch {
        return res.status(400).json({ message: "Telefone inválido" });
      }

      // Check if user already exists. Email stays the account key for both kinds.
      const existingUser = await storage.getUserByEmail(body.email);
      if (existingUser) {
        // A guest row (ADR-017) has tickets but no password: the mailbox owner claims it
        // through the e-mailed link, so whoever typed the address here cannot take it over.
        if (!hasPassword(existingUser)) {
          await emailService.sendPasswordResetEmail(existingUser, { purpose: "create" });
          return res.status(409).json({
            code: "guest_account_claim",
            message: "Este e-mail já tem ingressos. Enviamos um link para você criar sua senha.",
          });
        }
        return res.status(400).json({ message: "Email já cadastrado" });
      }

      // Hash password
      const hashedPassword = await bcrypt.hash(body.password, 10);

      // Create user
      const user = await storage.createUser({
        email: body.email,
        password: hashedPassword,
        name: toTitleCaseName(body.name),
        phone,
      });
      
      // ADR-017: no e-mail code. The account is logged in at once; its e-mail
      // becomes verified when the owner uses a link sent to it (reset-password).
      res.status(201).json({
        message: "Conta criada!",
        token: signSessionToken(user),
        user: { id: user.id, email: user.email, name: user.name, emailVerified: user.emailVerified },
      });
    } catch (error) {
      console.error("Registration error:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: error.errors[0].message });
      }
      if (isUsersEmailUniqueViolation(error)) {
        return res.status(400).json({ message: "Email já cadastrado" });
      }
      res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  app.post("/api/auth/login", async (req, res) => {
    try {
      const { email, password } = loginSchema.parse(req.body);

      const user = await storage.getUserByEmail(email);
      // A guest row (ADR-017) has no password: same answer as a wrong one.
      if (!user || !hasPassword(user)) {
        return res.status(401).json({ message: "Email ou senha incorretos" });
      }

      const isValidPassword = await bcrypt.compare(password, user.password);
      if (!isValidPassword) {
        return res.status(401).json({ message: "Email ou senha incorretos" });
      }

      res.json({
        token: signSessionToken(user),
        user: { id: user.id, email: user.email, name: user.name, emailVerified: user.emailVerified }
      });
    } catch (error) {
      console.error("Login error:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: error.errors[0].message });
      }
      res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  app.get("/api/auth/me", authenticateToken, async (req: any, res) => {
    res.json(toPublicUser(req.user));
  });

  app.get("/api/auth/verify-email", async (req, res) => {
    try {
      const { token } = req.query;
      
      if (!token || typeof token !== 'string') {
        return res.status(400).json({ message: "Token de verificação inválido" });
      }
      
      // Decode the token to get userId
      try {
        const decoded = jwt.verify(token, JWT_SECRET) as { userId: string, type: string };
        
        if (decoded.type !== 'email-verification') {
          return res.status(400).json({ message: "Token inválido" });
        }
        
        // A password holder who has not proved the mailbox does not become verified by a link:
        // anyone can register any e-mail. The mailbox owner sets a new password instead, which
        // ends every other session (pv) and verifies the row.
        const linked = await storage.getUser(decoded.userId);
        if (linked && hasPassword(linked) && linked.emailVerified !== true) {
          await emailService.sendPasswordResetEmail(linked, { purpose: "link" });
          return res.status(409).json({
            code: "password_reset_required",
            message: "Para ver seus ingressos, crie uma nova senha pelo link que enviamos para o seu e-mail.",
          });
        }

        const success = await storage.verifyUserEmail(decoded.userId);
        
        if (success) {
          // passwordSet lets the page offer "Crie sua senha" to a password-less (guest) row.
          res.json({
            message: "Email verificado com sucesso! Você já pode fazer login.",
            passwordSet: linked ? hasPassword(linked) : false,
          });
        } else {
          res.status(404).json({ message: "Usuário não encontrado" });
        }
      } catch (tokenError) {
        return res.status(400).json({ message: "Token de verificação expirado ou inválido" });
      }
    } catch (error) {
      console.error("Email verification error:", error);
      res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  app.post("/api/auth/forgot-password", async (req, res) => {
    try {
        const { email } = req.body;
        if (!email) {
            return res.status(400).json({ message: "O e-mail é obrigatório" });
        }

        const user = await storage.getUserByEmail(email);

        // For security, always return a success message, even if the user doesn't exist.
        if (user) {
            await emailService.sendPasswordResetEmail(user, { purpose: hasPassword(user) ? "reset" : "create" });
        }

        res.status(200).json({ message: "Se o e-mail estiver cadastrado, um link de redefinição foi enviado." });
    } catch (error) {
        console.error("Forgot password error:", error);
        res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // "Esqueci meu e-mail": the only thing that leaves here is a masked e-mail. Never name, id,
  // phone or the full address. No e-mail is sent.
  app.post("/api/auth/lookup-email", lookupEmailLimiter, async (req, res) => {
    try {
      const body = req.body ?? {};
      const isForeigner = body.isForeigner;
      if (isForeigner !== undefined && typeof isForeigner !== "boolean") {
        return res.status(400).json({ message: "Documento inválido" });
      }
      const foreign = isForeigner === true;
      // Each side takes only its own document, as on the signup/inscription forms.
      if (foreign ? body.cpf : body.foreignDocument) {
        return res.status(400).json({ message: "Documento inválido" });
      }
      const raw = foreign ? body.foreignDocument : body.cpf;
      if (typeof raw !== "string" || raw.length > 64) {
        return res.status(400).json({ message: "Documento inválido" });
      }
      const identity = resolveRegisterIdentity(
        foreign ? { isForeigner: true, foreignDocument: raw } : { isForeigner: false, cpf: raw },
      );
      if (!identity.ok) {
        return res.status(400).json({ message: identity.message });
      }
      const user = identity.isForeigner
        ? await storage.getUserByForeignDocument(identity.foreignDocument!)
        : await storage.getUserByCpf(identity.cpf!);
      if (!user) return res.status(200).json({ found: false });
      res.status(200).json({ found: true, maskedEmail: maskEmail(user.email) });
    } catch (error) {
      console.error("Lookup email error:", error);
      res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  app.post("/api/auth/reset-password", async (req, res) => {
    try {
        const { token, newPassword } = req.body;

        if (!token || !newPassword) {
            return res.status(400).json({ message: "Token e nova senha são obrigatórios." });
        }
        if (typeof newPassword !== "string" || newPassword.length < 6) {
            return res.status(400).json({ message: "Nova senha deve ter pelo menos 6 caracteres" });
        }

        if (typeof token !== "string") {
            return res.status(400).json({ message: "Link de redefinição inválido ou expirado." });
        }
        // Single use: the token carries the password version it was issued for, and the new
        // hash below changes it. Expired and tampered tokens read as null too.
        const resetUser = await passwordResetUserFromToken(token);
        if (!resetUser) {
            return res.status(400).json({ message: "Link de redefinição inválido ou expirado." });
        }

        const hashedPassword = await bcrypt.hash(newPassword, 10);
        // Only the owner of the mailbox gets the link, so this also verifies the
        // e-mail. The new hash ends every older session (pv claim).
        await storage.updateUser(resetUser.id, { password: hashedPassword, emailVerified: true });

        res.status(200).json({ message: "Senha redefinida com sucesso." });
    } catch (error) {
        console.error("Reset password error:", error);
        res.status(400).json({ message: "Link de redefinição inválido ou expirado." });
    }
  });

  app.post("/api/admin/generate-reset-link", authenticateToken, async (req: any, res) => {
  try {
    // 1. Check if the logged-in user is an admin
    if (!req.user.isAdmin) {
      return res.status(403).json({ message: "Acesso negado. Apenas administradores." });
    }

    const { email } = req.body;
    if (!email) {
      return res.status(400).json({ message: "Email is required" });
    }

    // 2. Find the user to reset
    const userToReset = await storage.getUserByEmail(email);
    if (!userToReset) {
      return res.status(404).json({ message: "User not found" });
    }

    // 3. Manually create the password reset token
    // This token is identical to the one your /reset-password endpoint expects
    const token = signPasswordResetToken(userToReset);

    // 4. Construct the full URL
    // Make sure to use your *frontend* domain here
    const resetUrl = `${req.protocol}://${req.get('host')}/reset-password?token=${token}`;

    // 5. Return the link to the admin
    res.json({ 
      message: "Password reset link generated successfully",
      resetUrl: resetUrl 
    });

  } catch (error) {
    console.error("Error generating reset link:", error);
    res.status(500).json({ message: "Erro interno do servidor" });
  }
});

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 25 * 1024 * 1024 },
  });

  const uploadCoverImage = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
      const allowed = ["image/jpeg", "image/jpg", "image/png", "image/webp"];
      if (allowed.includes(file.mimetype)) {
        cb(null, true);
      } else {
        cb(new Error("Only JPEG, PNG, and WebP images are allowed"));
      }
    },
  });

  // Events routes
  app.get("/api/events", async (req, res) => {
    try {
      const events = await storage.getEvents();
      res.json(events.map(toPublicEvent));
    } catch (error) {
      console.error("Get events error:", error);
      res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  app.get("/api/events/:id", async (req, res) => {
    try {
      const { id } = req.params;
      const event = await storage.getEvent(id);
      
      if (!event) {
        return res.status(404).json({ message: "Evento não encontrado" });
      }

      res.json(toPublicEvent(event));
    } catch (error) {
      console.error("Get event error:", error);
      res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  app.get("/api/admin/events", authenticateToken, async (req: any, res) => {
    try {
      if (!req.user.isAdmin) {
        return res.status(403).json({ message: "Acesso negado. Apenas administradores." });
      }

      const q = req.query as Record<string, string | undefined>;
      const hasPage = q.page !== undefined && q.page !== "";
      const hasLimit = q.limit !== undefined && q.limit !== "";

      if (hasPage || hasLimit) {
        const page = Math.max(1, Number.parseInt(q.page ?? "1", 10) || 1);
        const limit = Math.min(100, Math.max(1, Number.parseInt(q.limit ?? "10", 10) || 10));
        const { events: pageEvents, total } = await storage.getAllEventsForAdminPaginated(page, limit);
        return res.json({ events: pageEvents, total, page, limit });
      }

      const allEvents = await storage.getAllEventsForAdmin();
      res.json(allEvents);
    } catch (error) {
      console.error("Get admin events error:", error);
      res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  app.post(
    "/api/admin/events",
    authenticateToken,
    (req, res, next) => {
      uploadCoverImage.single("coverImage")(req, res, (err: unknown) => {
        if (err instanceof multer.MulterError) {
          if (err.code === "LIMIT_FILE_SIZE") {
            return res.status(400).json({ error: "Image must be smaller than 5MB" });
          }
          return res.status(400).json({ error: err.message });
        }
        if (err) {
          const msg = err instanceof Error ? err.message : "Invalid file upload";
          return res.status(400).json({ error: msg });
        }
        next();
      });
    },
    async (req: any, res) => {
      try {
        if (!req.user.isAdmin) {
          return res.status(403).json({ message: "Acesso negado. Apenas administradores." });
        }

        const file = req.file as { buffer: Buffer; mimetype: string } | undefined;
        if (!file?.buffer) {
          return res.status(400).json({ error: "Cover image is required" });
        }

        const { title, description, date, location, price } = req.body as Record<
          string,
          string | undefined
        >;

        const npsTypeRaw = (req.body as Record<string, unknown>).nps_type;
        const npsTypeParsed = z.enum(["cdpi_event", "cdpi_apoiando"]).safeParse(npsTypeRaw);
        const npsType = npsTypeParsed.success ? npsTypeParsed.data : "cdpi_event";

        // multipart/form-data sends booleans as strings.
        const isFree = parseBooleanField((req.body as Record<string, unknown>).is_free);
        const salesClosed = parseBooleanField(
          (req.body as Record<string, unknown>).sales_closed,
        );
        const courtesyLimitParsed = parseCourtesyLimit(
          (req.body as Record<string, unknown>).courtesy_limit,
        );
        if (!courtesyLimitParsed.ok) {
          return res.status(400).json({ error: courtesyLimitParsed.error });
        }
        const registrationFormParsed = parseRegistrationFormField(
          (req.body as Record<string, unknown>).registration_form,
          [],
          randomUUID,
        );
        if (!registrationFormParsed.ok) {
          return res.status(400).json({ error: registrationFormParsed.error });
        }

        const modalityResolved = resolveCreateModality(
          req.body as Record<string, unknown>,
        );
        if (!modalityResolved.ok) {
          return res.status(400).json({ error: modalityResolved.error });
        }

        const textFields = { title, description, date, location, price } as const;
        for (const key of Object.keys(textFields) as (keyof typeof textFields)[]) {
          const v = textFields[key];
          if (typeof v !== "string" || !v.trim()) {
            return res.status(400).json({ error: `${key} is required` });
          }
        }

        const dateObj = parseBrazilEventLocalDateTime(String(date));
        if (Number.isNaN(dateObj.getTime())) {
          return res.status(400).json({ error: "date must be a valid date" });
        }

        const normalizedPrice = String(price).trim().replace(",", ".");
        const priceNum = Number(normalizedPrice);
        if (!Number.isFinite(priceNum) || priceNum < 0) {
          return res.status(400).json({ error: "price must be a valid non-negative number" });
        }

        const mimeToExt: Record<string, string> = {
          "image/jpeg": "jpeg",
          "image/jpg": "jpg",
          "image/png": "png",
          "image/webp": "webp",
        };
        const ext = mimeToExt[file.mimetype];
        if (!ext) {
          return res.status(400).json({ error: "Invalid image type" });
        }

        const key = `events/covers/${randomUUID()}.${ext}`;
        let imageUrl: string;
        try {
          // Event cover uses s3Service.uploadBuffer (same as certificate template / QR uploads).
          imageUrl = await s3Service.uploadBuffer(file.buffer, key, file.mimetype);
        } catch (uploadErr: unknown) {
          const detail = uploadErr instanceof Error ? uploadErr.message : String(uploadErr);
          return res.status(500).json({
            error: "Failed to upload cover image",
            detail,
          });
        }

        const [newEvent] = await db
          .insert(events)
          .values({
            title: title!.trim(),
            description: description!.trim(),
            date: dateObj,
            location: location!.trim(),
            price: normalizeEventPrice(normalizedPrice, isFree),
            imageUrl,
            npsType,
            isFree,
            salesClosed,
            modality: modalityResolved.modality,
            meetingUrl: modalityResolved.meetingUrl,
            meetingPassword: modalityResolved.meetingPassword,
            whatsappGroupUrl: modalityResolved.whatsappGroupUrl,
            confirmationEmailHtml: modalityResolved.confirmationEmailHtml,
            courtesyLimit: courtesyLimitParsed.value,
            registrationForm: registrationFormParsed.value,
          })
          .returning();

        return res.status(201).json(newEvent);
      } catch (error: any) {
        const code = error?.code ?? error?.cause?.code;
        if (code === "23505") {
          return res.status(409).json({ error: "An event with this name already exists" });
        }
        console.error("POST /api/admin/events:", error);
        return res.status(500).json({ error: "Failed to create event" });
      }
    },
  );

  app.get("/api/admin/events/:eventId", authenticateToken, async (req: any, res) => {
    try {
      if (!req.user.isAdmin) {
        return res.status(403).json({ message: "Acesso negado. Apenas administradores." });
      }
      const parsed = z.string().uuid().safeParse(req.params.eventId);
      if (!parsed.success) {
        return res.status(400).json({ error: "Invalid event id" });
      }
      const event = await storage.getEvent(parsed.data);
      if (!event) {
        return res.status(404).json({ error: "Event not found" });
      }
      res.json(event);
    } catch (error) {
      console.error("GET /api/admin/events/:eventId:", error);
      res.status(500).json({ error: "Failed to load event" });
    }
  });

  app.patch("/api/admin/events/:eventId/courtesy-template", authenticateToken, async (req: any, res) => {
    try {
      if (!req.user.isAdmin) {
        return res.status(403).json({ message: "Acesso negado. Apenas administradores." });
      }
      const parsedId = z.string().uuid().safeParse(req.params.eventId);
      if (!parsedId.success) {
        return res.status(400).json({ error: "Invalid event id" });
      }
      const eventId = parsedId.data;

      const body = req.body as { template?: unknown; subject?: unknown };
      if (typeof body.template !== "string") {
        return res.status(400).json({ error: "template must be a string" });
      }
      if (body.template.length > 50_000) {
        return res.status(400).json({ error: "template exceeds maximum length" });
      }

      const existing = await storage.getEvent(eventId);
      if (!existing) {
        return res.status(404).json({ error: "Event not found" });
      }

      const sanitized = sanitizeCourtesyTemplateHtml(body.template);
      const trimmed = sanitized.trim();
      const isEmpty =
        trimmed === "" || trimmed === "<p></p>" || sanitized.replace(/\s/g, "") === "<p></p>";
      const toStore: string | null = isEmpty ? null : sanitized;

      const updates: Partial<Event> = { courtesyTemplate: toStore };

      if (Object.prototype.hasOwnProperty.call(body, "subject")) {
        const sub = validateEmailSubjectTemplateInput(body.subject);
        if (!sub.ok) {
          return res.status(400).json({ error: sub.error });
        }
        updates.courtesyEmailSubject = sub.value === "" ? null : sub.value;
      }

      const updated = await storage.updateEvent(eventId, updates);
      if (!updated) {
        return res.status(404).json({ error: "Event not found" });
      }

      return res.status(200).json({
        success: true,
        eventId,
        templateLength: toStore?.length ?? 0,
      });
    } catch (error) {
      console.error("PATCH /api/admin/events/:eventId/courtesy-template:", error);
      return res.status(500).json({ error: "Failed to save template" });
    }
  });

  // ── Reminder template routes ────────────────────────────────────────────

  app.get("/api/admin/events/:eventId/reminder-template", authenticateToken, async (req: any, res) => {
    try {
      if (!req.user.isAdmin) {
        return res.status(403).json({ message: "Acesso negado. Apenas administradores." });
      }
      const parsedId = z.string().uuid().safeParse(req.params.eventId);
      if (!parsedId.success) {
        return res.status(400).json({ error: "Invalid event id" });
      }
      const row = await storage.getReminderTemplate(parsedId.data);
      return res.status(200).json({
        body: row?.body ?? "",
        subject: row?.subject ?? "",
      });
    } catch (error) {
      console.error("GET /api/admin/events/:eventId/reminder-template:", error);
      return res.status(500).json({ error: "Failed to fetch reminder template" });
    }
  });

  app.patch("/api/admin/events/:eventId/reminder-template", authenticateToken, async (req: any, res) => {
    try {
      if (!req.user.isAdmin) {
        return res.status(403).json({ message: "Acesso negado. Apenas administradores." });
      }
      const parsedId = z.string().uuid().safeParse(req.params.eventId);
      if (!parsedId.success) {
        return res.status(400).json({ error: "Invalid event id" });
      }
      const eventId = parsedId.data;

      const reqBody = req.body as { body?: unknown; subject?: unknown };
      const { body, subject } = reqBody;
      if (typeof body !== "string") {
        return res.status(400).json({ error: "body must be a string" });
      }
      if (body.length > 50_000) {
        return res.status(400).json({ error: "body exceeds maximum length" });
      }

      const event = await storage.getEvent(eventId);
      if (!event) {
        return res.status(404).json({ error: "Event not found" });
      }

      let subjectToPersist: string | undefined;
      if (Object.prototype.hasOwnProperty.call(reqBody, "subject")) {
        const sub = validateEmailSubjectTemplateInput(subject);
        if (!sub.ok) {
          return res.status(400).json({ error: sub.error });
        }
        subjectToPersist = sub.value;
      }

      const sanitized = sanitizeCourtesyTemplateHtml(body);
      await storage.upsertReminderTemplate(eventId, sanitized, subjectToPersist);
      return res.status(200).json({ success: true });
    } catch (error) {
      console.error("PATCH /api/admin/events/:eventId/reminder-template:", error);
      return res.status(500).json({ error: "Failed to save reminder template" });
    }
  });

  app.get(
    "/api/admin/events/:eventId/courtesy-unredeemed-total",
    authenticateToken,
    async (req: any, res) => {
      try {
        if (!req.user.isAdmin) {
          return res.status(403).json({ message: "Acesso negado. Apenas administradores." });
        }
        const parsedId = z.string().uuid().safeParse(req.params.eventId);
        if (!parsedId.success) {
          return res.status(400).json({ error: "Invalid event id" });
        }
        const eventId = parsedId.data;
        const event = await storage.getEvent(eventId);
        if (!event) {
          return res.status(404).json({ message: "Evento não encontrado." });
        }
        const totalRemainingSlots =
          await storage.getCourtesyUnredeemedSlotTotalForEvent(eventId);
        return res.status(200).json({ totalRemainingSlots });
      } catch (error) {
        console.error(
          "GET /api/admin/events/:eventId/courtesy-unredeemed-total:",
          error,
        );
        return res.status(500).json({ error: "Erro ao calcular cortesias não resgatadas." });
      }
    },
  );

  app.post(
    "/api/admin/events/:eventId/reminder-send",
    authenticateToken,
    upload.fields([{ name: "attachment", maxCount: 1 }]),
    async (req: any, res) => {
      try {
        if (!req.user.isAdmin) {
          return res.status(403).json({ message: "Acesso negado. Apenas administradores." });
        }
        const parsedId = z.string().uuid().safeParse(req.params.eventId);
        if (!parsedId.success) {
          return res.status(400).json({ error: "Invalid event id" });
        }
        const eventId = parsedId.data;

        const event = await storage.getEvent(eventId);
        if (!event) {
          return res.status(404).json({ message: "Evento não encontrado." });
        }
        if (!event.isActive) {
          return res.status(422).json({ message: "Evento indisponível para envio." });
        }

        const attachmentFile = req.files?.attachment?.[0] ?? null;
        const attachmentData = attachmentFile
          ? JSON.stringify({
              filename: attachmentFile.originalname,
              content: attachmentFile.buffer.toString("base64"),
              type: attachmentFile.mimetype,
            })
          : null;

        await storage.addReminderJobToQueue({
          eventId,
          attachmentData,
          createdBy: req.user.id,
        });

        return res.status(202).json({
          message: "Lembretes enfileirados. Os e-mails serão enviados em breve.",
        });
      } catch (error) {
        console.error("POST /api/admin/events/:eventId/reminder-send:", error);
        return res.status(500).json({ error: "Erro ao enfileirar lembretes." });
      }
    },
  );

  // ── Communicate (announcement) template & send ─────────────────────────

  app.get("/api/admin/events/:eventId/communicate-template", authenticateToken, async (req: any, res) => {
    try {
      if (!req.user.isAdmin) {
        return res.status(403).json({ message: "Acesso negado. Apenas administradores." });
      }
      const parsedId = z.string().uuid().safeParse(req.params.eventId);
      if (!parsedId.success) {
        return res.status(400).json({ error: "Invalid event id" });
      }
      const row = await storage.getCommunicateTemplate(parsedId.data);
      return res.status(200).json({
        body: row?.body ?? "",
        subject: row?.subject ?? "",
      });
    } catch (error) {
      console.error("GET /api/admin/events/:eventId/communicate-template:", error);
      return res.status(500).json({ error: "Failed to fetch communicate template" });
    }
  });

  app.patch("/api/admin/events/:eventId/communicate-template", authenticateToken, async (req: any, res) => {
    try {
      if (!req.user.isAdmin) {
        return res.status(403).json({ message: "Acesso negado. Apenas administradores." });
      }
      const parsedId = z.string().uuid().safeParse(req.params.eventId);
      if (!parsedId.success) {
        return res.status(400).json({ error: "Invalid event id" });
      }
      const eventId = parsedId.data;

      const reqBody = req.body as { body?: unknown; subject?: unknown };
      const { body, subject } = reqBody;
      if (typeof body !== "string") {
        return res.status(400).json({ error: "body must be a string" });
      }
      if (body.length > 50_000) {
        return res.status(400).json({ error: "body exceeds maximum length" });
      }

      const event = await storage.getEvent(eventId);
      if (!event) {
        return res.status(404).json({ error: "Event not found" });
      }

      let subjectToPersist: string | undefined;
      if (Object.prototype.hasOwnProperty.call(reqBody, "subject")) {
        const sub = validateEmailSubjectTemplateInput(subject);
        if (!sub.ok) {
          return res.status(400).json({ error: sub.error });
        }
        subjectToPersist = sub.value;
      }

      const sanitized = sanitizeCourtesyTemplateHtml(body);
      await storage.upsertCommunicateTemplate(eventId, sanitized, subjectToPersist);
      return res.status(200).json({ success: true });
    } catch (error) {
      console.error("PATCH /api/admin/events/:eventId/communicate-template:", error);
      return res.status(500).json({ error: "Failed to save communicate template" });
    }
  });

  app.get(
    "/api/admin/events/:eventId/communicate-recipient-counts",
    authenticateToken,
    async (req: any, res) => {
      try {
        if (!req.user.isAdmin) {
          return res.status(403).json({ message: "Acesso negado. Apenas administradores." });
        }
        const parsedId = z.string().uuid().safeParse(req.params.eventId);
        if (!parsedId.success) {
          return res.status(400).json({ error: "Invalid event id" });
        }
        const eventId = parsedId.data;
        const event = await storage.getEvent(eventId);
        if (!event) {
          return res.status(404).json({ message: "Evento não encontrado." });
        }
        const counts = await storage.getCommunicateRecipientCounts(eventId);
        return res.status(200).json(counts);
      } catch (error) {
        console.error(
          "GET /api/admin/events/:eventId/communicate-recipient-counts:",
          error,
        );
        return res.status(500).json({ error: "Erro ao calcular destinatários." });
      }
    },
  );

  app.post(
    "/api/admin/events/:eventId/communicate-send",
    authenticateToken,
    upload.fields([{ name: "attachment", maxCount: 1 }]),
    async (req: any, res) => {
      try {
        if (!req.user.isAdmin) {
          return res.status(403).json({ message: "Acesso negado. Apenas administradores." });
        }
        const parsedId = z.string().uuid().safeParse(req.params.eventId);
        if (!parsedId.success) {
          return res.status(400).json({ error: "Invalid event id" });
        }
        const eventId = parsedId.data;

        const event = await storage.getEvent(eventId);
        if (!event) {
          return res.status(404).json({ message: "Evento não encontrado." });
        }
        if (!event.isActive) {
          return res.status(422).json({ message: "Evento indisponível para envio." });
        }

        const rawMode =
          typeof req.body?.recipientMode === "string"
            ? req.body.recipientMode
            : "";
        const modeParsed = communicateRecipientModeSchema.safeParse(rawMode);
        if (!modeParsed.success) {
          return res.status(400).json({
            error: "recipientMode inválido",
            valid: communicateRecipientModes,
          });
        }
        const recipientMode = modeParsed.data;

        const templateRow = await storage.getCommunicateTemplate(eventId);
        const templateBody = templateRow?.body?.trim() ?? "";
        if (!templateBody) {
          return res.status(422).json({
            message:
              "Configure o template de comunicado para este evento antes de enviar.",
          });
        }

        const sendError = communicateSendError({
          modality: event.modality,
          mode: recipientMode,
          subject: templateRow?.subject ?? "",
          body: templateBody,
        });
        if (sendError) {
          return res.status(422).json({ message: sendError });
        }

        const attachmentFile = req.files?.attachment?.[0] ?? null;
        const attachmentData = attachmentFile
          ? JSON.stringify({
              filename: attachmentFile.originalname,
              content: attachmentFile.buffer.toString("base64"),
              type: attachmentFile.mimetype,
            })
          : null;

        await storage.addCommunicateJobToQueue({
          eventId,
          recipientMode,
          attachmentData,
          createdBy: req.user.id,
        });

        return res.status(202).json({
          message: "Comunicados enfileirados. Os e-mails serão enviados em breve.",
        });
      } catch (error) {
        console.error("POST /api/admin/events/:eventId/communicate-send:", error);
        return res.status(500).json({ error: "Erro ao enfileirar comunicados." });
      }
    },
  );

  /** Shared validation for communicate preview / test-send bodies. */
  function parseCommunicateDraft(
    raw: unknown,
  ): { ok: true; subject: string; body: string; mode?: CommunicateRecipientMode } | { ok: false; error: string } {
    const b = (raw ?? {}) as { subject?: unknown; body?: unknown; mode?: unknown };
    if (typeof b.body !== "string") return { ok: false, error: "body must be a string" };
    if (b.body.length > 50_000) return { ok: false, error: "body exceeds maximum length" };
    const sub = validateEmailSubjectTemplateInput(b.subject ?? "");
    if (!sub.ok) return { ok: false, error: sub.error };
    let mode: CommunicateRecipientMode | undefined;
    if (b.mode !== undefined && b.mode !== null) {
      const m = communicateRecipientModeSchema.safeParse(b.mode);
      if (!m.success) return { ok: false, error: "mode inválido" };
      mode = m.data;
    }
    return {
      ok: true,
      subject: sub.value ?? "",
      body: sanitizeCourtesyTemplateHtml(b.body),
      mode,
    };
  }

  app.post(
    "/api/admin/events/:eventId/communicate-preview",
    authenticateToken,
    async (req: any, res) => {
      try {
        if (!req.user.isAdmin) {
          return res.status(403).json({ message: "Acesso negado. Apenas administradores." });
        }
        const parsedId = z.string().uuid().safeParse(req.params.eventId);
        if (!parsedId.success) {
          return res.status(400).json({ error: "Invalid event id" });
        }
        const draft = parseCommunicateDraft(req.body);
        if (!draft.ok) {
          return res.status(400).json({ message: draft.error, error: draft.error });
        }
        const event = await storage.getEvent(parsedId.data);
        if (!event) {
          return res.status(404).json({ message: "Evento não encontrado." });
        }
        const rendered = renderCommunicateDraft({
          event,
          subject: draft.subject,
          body: draft.body,
          recipientName: req.user.name || "Participante",
        });
        const warning = communicateSendError({
          modality: event.modality,
          mode: draft.mode,
          subject: draft.subject,
          body: draft.body,
        });
        return res.status(200).json({ subject: rendered.subject, html: rendered.html, warning });
      } catch (error) {
        console.error("POST /api/admin/events/:eventId/communicate-preview:", error);
        return res.status(500).json({ error: "Erro ao gerar a pré-visualização." });
      }
    },
  );

  app.post(
    "/api/admin/events/:eventId/communicate-test-send",
    authenticateToken,
    async (req: any, res) => {
      try {
        if (!req.user.isAdmin) {
          return res.status(403).json({ message: "Acesso negado. Apenas administradores." });
        }
        const parsedId = z.string().uuid().safeParse(req.params.eventId);
        if (!parsedId.success) {
          return res.status(400).json({ error: "Invalid event id" });
        }
        const draft = parseCommunicateDraft(req.body);
        if (!draft.ok) {
          return res.status(400).json({ message: draft.error, error: draft.error });
        }
        const event = await storage.getEvent(parsedId.data);
        if (!event) {
          return res.status(404).json({ message: "Evento não encontrado." });
        }
        if (!draft.body.trim()) {
          return res.status(422).json({ message: "Escreva a mensagem antes de enviar um teste." });
        }
        const sendError = communicateSendError({
          modality: event.modality,
          subject: draft.subject,
          body: draft.body,
        });
        if (sendError) {
          return res.status(422).json({ message: sendError });
        }
        const rendered = renderCommunicateMessage({
          event,
          subject: draft.subject,
          body: draft.body,
          recipientName: req.user.name || "Participante",
        });
        const ok = await emailService.sendCommunicateEmail(
          req.user.email,
          rendered.messageBoxHtml,
          rendered.subject,
        );
        if (!ok) {
          return res.status(502).json({ message: "Não foi possível enviar o e-mail de teste." });
        }
        return res.status(200).json({ sentTo: req.user.email });
      } catch (error) {
        console.error("POST /api/admin/events/:eventId/communicate-test-send:", error);
        return res.status(500).json({ error: "Erro ao enviar o e-mail de teste." });
      }
    },
  );

  // ── End reminder template routes ─────────────────────────────────────────

  app.patch(
    "/api/admin/events/:eventId",
    authenticateToken,
    (req, res, next) => {
      uploadCoverImage.single("coverImage")(req, res, (err: unknown) => {
        if (err instanceof multer.MulterError) {
          if (err.code === "LIMIT_FILE_SIZE") {
            return res.status(400).json({ error: "Image must be smaller than 5MB" });
          }
          return res.status(400).json({ error: err.message });
        }
        if (err) {
          const msg = err instanceof Error ? err.message : "Invalid file upload";
          return res.status(400).json({ error: msg });
        }
        next();
      });
    },
    async (req: any, res) => {
      try {
        if (!req.user.isAdmin) {
          return res.status(403).json({ message: "Acesso negado. Apenas administradores." });
        }
        const parsed = z.string().uuid().safeParse(req.params.eventId);
        if (!parsed.success) {
          return res.status(400).json({ error: "Invalid event id" });
        }
        const eventId = parsed.data;

        const existing = await storage.getEvent(eventId);
        if (!existing) {
          return res.status(404).json({ error: "Event not found" });
        }

        const body = req.body as Record<string, string | undefined>;

        // Optimistic concurrency: the admin client sends the updatedAt it loaded.
        // Absent (old admin bundle) means no check.
        let expectedUpdatedAt: Date | undefined;
        if (body.updated_at !== undefined) {
          const sent = new Date(String(body.updated_at));
          if (Number.isNaN(sent.getTime())) {
            return res.status(400).json({ error: "updated_at must be an ISO date" });
          }
          if (!existing.updatedAt || sent.getTime() !== existing.updatedAt.getTime()) {
            return res.status(409).json({ message: EVENT_EDIT_CONFLICT });
          }
          expectedUpdatedAt = sent;
        }
        const payload: Partial<{
          title: string;
          description: string;
          date: Date;
          location: string;
          price: string;
          imageUrl: string;
          npsType: "cdpi_event" | "cdpi_apoiando";
          isFree: boolean;
          salesClosed: boolean;
          modality: "presencial" | "online";
          meetingUrl: string | null;
          meetingPassword: string | null;
          whatsappGroupUrl: string | null;
          confirmationEmailHtml: string | null;
          courtesyLimit: number | null;
          registrationForm: Event["registrationForm"];
        }> = {};

        if (Object.prototype.hasOwnProperty.call(body, "title")) {
          const v = body.title;
          if (typeof v !== "string" || !v.trim()) {
            return res.status(400).json({ error: "title must be a non-empty string" });
          }
          const t = v.trim();
          if (t !== existing.title) payload.title = t;
        }

        if (Object.prototype.hasOwnProperty.call(body, "description")) {
          const v = body.description;
          if (typeof v !== "string" || !v.trim()) {
            return res.status(400).json({ error: "description must be a non-empty string" });
          }
          const t = v.trim();
          if (t !== existing.description) payload.description = t;
        }

        if (Object.prototype.hasOwnProperty.call(body, "location")) {
          const v = body.location;
          if (typeof v !== "string" || !v.trim()) {
            return res.status(400).json({ error: "location must be a non-empty string" });
          }
          const t = v.trim();
          if (t !== existing.location) payload.location = t;
        }

        if (Object.prototype.hasOwnProperty.call(body, "date")) {
          const v = body.date;
          if (typeof v !== "string" || !v.trim()) {
            return res.status(400).json({ error: "date must be a non-empty string" });
          }
          const dateObj = parseBrazilEventLocalDateTime(v);
          if (Number.isNaN(dateObj.getTime())) {
            return res.status(400).json({ error: "date must be a valid date" });
          }

          const prev = existing.date instanceof Date ? existing.date : new Date(existing.date as string);
          if (dateObj.getTime() !== prev.getTime()) {
            payload.date = dateObj;
          }
        }

        // Read the flags first: whether the event is free decides what the
        // price is allowed to be, below.
        if (Object.prototype.hasOwnProperty.call(body, "is_free")) {
          const v = parseBooleanField(body.is_free);
          if (v !== (existing.isFree ?? false)) payload.isFree = v;
        }

        if (Object.prototype.hasOwnProperty.call(body, "sales_closed")) {
          const v = parseBooleanField(body.sales_closed);
          if (v !== (existing.salesClosed ?? false)) payload.salesClosed = v;
        }

        /** Free state after this PATCH is applied. */
        const effectiveIsFree = payload.isFree ?? existing.isFree ?? false;

        if (Object.prototype.hasOwnProperty.call(body, "price")) {
          const v = body.price;
          if (typeof v !== "string" || !v.trim()) {
            return res.status(400).json({ error: "price must be a non-empty string" });
          }
          const normalizedPrice = String(v).trim().replace(",", ".");
          const priceNum = Number(normalizedPrice);
          if (!Number.isFinite(priceNum) || priceNum < 0) {
            return res.status(400).json({ error: "price must be a valid non-negative number" });
          }
          const prevNum = Number(String(existing.price).replace(",", "."));
          if (!Number.isFinite(prevNum) || priceNum !== prevNum) {
            payload.price = normalizedPrice;
          }
        }

        // A free event is always stored at 0, whatever the client sent. This
        // also keeps the events_free_price_zero_chk constraint satisfied when
        // an existing paid event is switched to free.
        if (effectiveIsFree) {
          const prevNum = Number(String(existing.price).replace(",", "."));
          if (payload.price !== undefined || prevNum !== 0) {
            payload.price = "0.00";
          }
        }

        if (Object.prototype.hasOwnProperty.call(body, "nps_type")) {
          const v = body.nps_type;
          const parsedNps = z.enum(["cdpi_event", "cdpi_apoiando"]).safeParse(v);
          if (!parsedNps.success) {
            return res.status(400).json({ error: "nps_type must be cdpi_event or cdpi_apoiando" });
          }
          if (parsedNps.data !== existing.npsType) {
            payload.npsType = parsedNps.data;
          }
        }

        const modalityPatch = resolvePatchModality({
          body: body as Record<string, unknown>,
          existing: {
            modality: existing.modality,
            meetingUrl: existing.meetingUrl,
            meetingPassword: existing.meetingPassword,
            whatsappGroupUrl: existing.whatsappGroupUrl,
            confirmationEmailHtml: existing.confirmationEmailHtml,
          },
        });
        if (!modalityPatch.ok) {
          return res.status(400).json({ error: modalityPatch.error });
        }
        if (modalityPatch.updates.modality !== undefined) {
          payload.modality = modalityPatch.updates.modality;
        }
        if (modalityPatch.updates.meetingUrl !== undefined) {
          payload.meetingUrl = modalityPatch.updates.meetingUrl;
        }
        if (modalityPatch.updates.meetingPassword !== undefined) {
          payload.meetingPassword = modalityPatch.updates.meetingPassword;
        }
        if (modalityPatch.updates.whatsappGroupUrl !== undefined) {
          payload.whatsappGroupUrl = modalityPatch.updates.whatsappGroupUrl;
        }
        if (modalityPatch.updates.confirmationEmailHtml !== undefined) {
          payload.confirmationEmailHtml =
            modalityPatch.updates.confirmationEmailHtml;
        }

        if (Object.prototype.hasOwnProperty.call(body, "courtesy_limit")) {
          const parsedLimit = parseCourtesyLimit(body.courtesy_limit);
          if (!parsedLimit.ok) {
            return res.status(400).json({ error: parsedLimit.error });
          }
          if (parsedLimit.value !== (existing.courtesyLimit ?? null)) {
            payload.courtesyLimit = parsedLimit.value;
          }
        }

        // Missing leaves the form unchanged (the sales toggle does not send
        // it). Removed questions are archived, never deleted, so answers
        // already given keep their export column.
        if (Object.prototype.hasOwnProperty.call(body, "registration_form")) {
          const registrationFormParsed = parseRegistrationFormField(
            body.registration_form,
            existing.registrationForm,
            randomUUID,
          );
          if (!registrationFormParsed.ok) {
            return res.status(400).json({ error: registrationFormParsed.error });
          }
          if (!registrationFormsEqual(registrationFormParsed.value, existing.registrationForm)) {
            payload.registrationForm = registrationFormParsed.value;
          }
        }

        const file = req.file as { buffer: Buffer; mimetype: string } | undefined;
        if (file?.buffer) {
          const mimeToExt: Record<string, string> = {
            "image/jpeg": "jpeg",
            "image/jpg": "jpg",
            "image/png": "png",
            "image/webp": "webp",
          };
          const ext = mimeToExt[file.mimetype];
          if (!ext) {
            return res.status(400).json({ error: "Invalid image type" });
          }
          const key = `events/covers/${randomUUID()}.${ext}`;
          try {
            const imageUrl = await s3Service.uploadBuffer(file.buffer, key, file.mimetype);
            if (imageUrl !== existing.imageUrl) {
              payload.imageUrl = imageUrl;
            }
          } catch (uploadErr: unknown) {
            const detail = uploadErr instanceof Error ? uploadErr.message : String(uploadErr);
            return res.status(500).json({
              error: "Failed to upload cover image",
              detail,
            });
          }
        }

        if (Object.keys(payload).length === 0) {
          if (
            existing.courtesyLimit != null &&
            Object.prototype.hasOwnProperty.call(body, "courtesy_limit") &&
            isCourtesyLimitReached(
              await storage.countPaidCourtesyRedeems(eventId),
              existing.courtesyLimit,
            )
          ) {
            await storage.disableEventCourtesyLinks(eventId);
          }
          return res.status(200).json(existing);
        }

        const updated = await storage.updateEvent(eventId, payload as Partial<Event>, { expectedUpdatedAt });
        if (!updated) {
          // The conditional write found the row changed (or gone) since the check above.
          if (expectedUpdatedAt && (await storage.getEvent(eventId))) {
            return res.status(409).json({ message: EVENT_EDIT_CONFLICT });
          }
          return res.status(404).json({ error: "Event not found" });
        }
        if (
          updated.courtesyLimit != null &&
          isCourtesyLimitReached(
            await storage.countPaidCourtesyRedeems(eventId),
            updated.courtesyLimit,
          )
        ) {
          await storage.disableEventCourtesyLinks(eventId);
        }
        return res.status(200).json(updated);
      } catch (error: any) {
        const code = error?.code ?? error?.cause?.code;
        if (code === "23505") {
          return res.status(409).json({ error: "An event with this name already exists" });
        }
        console.error("PATCH /api/admin/events/:eventId:", error);
        return res.status(500).json({ error: "Failed to update event" });
      }
    },
  );

  app.delete("/api/admin/events/:eventId", authenticateToken, async (req: any, res) => {
    try {
      if (!req.user.isAdmin) {
        return res.status(403).json({ message: "Acesso negado. Apenas administradores." });
      }
      const parsed = z.string().uuid().safeParse(req.params.eventId);
      if (!parsed.success) {
        return res.status(400).json({ error: "Invalid event id" });
      }
      const eventId = parsed.data;
      const existing = await storage.getEvent(eventId);
      if (!existing) {
        return res.status(404).json({ error: "Event not found" });
      }
      const ok = await storage.deleteEvent(eventId);
      if (!ok) {
        return res.status(500).json({ error: "Failed to delete event" });
      }
      return res.status(204).send();
    } catch (error) {
      console.error("DELETE /api/admin/events/:eventId:", error);
      res.status(500).json({ error: "Failed to delete event" });
    }
  });

  app.get("/api/admin/events/:eventId/participants", authenticateToken, async (req: any, res) => {
    try {
      if (!req.user.isAdmin) {
        return res.status(403).json({ message: "Acesso negado. Apenas administradores." });
      }
      const parsed = z.string().uuid().safeParse(req.params.eventId);
      if (!parsed.success) {
        return res.status(400).json({ message: "eventId inválido" });
      }
      const eventId = parsed.data;

      const ticketIdQuery = req.query.ticketId;
      if (ticketIdQuery != null && ticketIdQuery !== "") {
        if (typeof ticketIdQuery !== "string") {
          return res.status(400).json({ message: "ticketId inválido" });
        }
        const ticketParsed = z.string().uuid().safeParse(ticketIdQuery);
        if (!ticketParsed.success) {
          return res.status(400).json({ message: "ticketId inválido" });
        }
        const ticketId = ticketParsed.data;
        const [row] = await db
          .select({ qrCodeData: orders.qrCodeData })
          .from(orders)
          .where(
            and(
              eq(orders.id, ticketId),
              eq(orders.eventId, eventId),
              eq(orders.status, "paid"),
            ),
          )
          .limit(1);

        const qrCodeData = row?.qrCodeData ?? "";
        const pngPrefix = "data:image/png;base64,";
        if (!qrCodeData.startsWith(pngPrefix) || qrCodeData.length <= pngPrefix.length) {
          return res.status(404).json({ message: "QR Code não encontrado" });
        }
        return res.json({ qrCodeData });
      }

      const event = await storage.getEvent(eventId);
      if (!event) {
        return res.status(404).json({ message: "Evento não encontrado" });
      }

      const rows = await db
        .select({
          userId: users.id,
          name: users.name,
          attendeeName: courtesyAttendees.name,
          attendeeEmail: courtesyAttendees.email,
          attendeePhone: courtesyAttendees.phone,
          userOccupation: users.occupation,
          userPartnerCompany: users.partnerCompany,
          userAreaOfActivity: users.areaOfActivity,
          cpf: users.cpf,
          foreignDocument: users.foreignDocument,
          userIsForeigner: users.isForeigner,
          userAddress: users.address,
          attendeeCpf: courtesyAttendees.cpf,
          attendeeForeignDocument: courtesyAttendees.foreignDocument,
          attendeeIsForeigner: courtesyAttendees.isForeigner,
          attendeeAddress: courtesyAttendees.address,
          registrationAnswers: orders.registrationAnswers,
          leadTag: orders.leadTag,
          email: users.email,
          phone: users.phone,
          ticketId: orders.id,
          paymentMethod: orders.paymentMethod,
          courtesyLinkId: orders.courtesyLinkId,
          courtesyAttendeeId: orders.courtesyAttendeeId,
          occupation: courtesyAttendees.occupation,
          partnerCompany: courtesyAttendees.partnerCompany,
          amntUsed: orders.amntUsed,
          maxUses: orders.maxUses,
          qrCodeUsed: orders.qrCodeUsed,
          qrCodeUsedAt: orders.qrCodeUsedAt,
          interestArea: orders.interestArea,
          hasQrCode: sql<boolean>`(${orders.qrCodeData} is not null and length(${orders.qrCodeData}) > 0)`,
        })
        .from(orders)
        .innerJoin(users, eq(orders.userId, users.id))
        .leftJoin(
          courtesyAttendees,
          eq(orders.courtesyAttendeeId, courtesyAttendees.id),
        )
        .where(
          and(
            eq(orders.eventId, eventId),
            eq(orders.status, "paid"),
          ),
        )
        .orderBy(asc(users.name));

      const data = rows.map((r) => {
        const used = r.amntUsed ?? 0;
        const maxU = r.maxUses ?? 1;
        // Cortesia vs pagamento comercial: somente `payment_method` / attendee cortesia (status sempre paid aqui).
        const orderStatus: "paid" | "courtesy" | "cancelled" =
          r.paymentMethod === "courtesy" || r.courtesyAttendeeId != null
            ? "courtesy"
            : "paid";
        const isCourtesyRow = r.courtesyAttendeeId != null;
        // Profile columns: the order's legacy answer first, else the profile. A
        // courtesy attendee is not the redeeming account, so only their own
        // fields apply (no area field exists for them: the answer or nothing).
        const merged = mergeLegacyIntoProfile(
          participantAnswers(r.registrationAnswers, r.interestArea),
          isCourtesyRow
            ? { occupation: r.occupation, partnerCompany: r.partnerCompany }
            : {
                occupation: r.userOccupation,
                partnerCompany: r.userPartnerCompany,
                areaOfActivity: r.userAreaOfActivity,
              },
        );
        return {
          userId: r.userId,
          name: isCourtesyRow ? (r.attendeeName ?? r.name) : r.name,
          // A courtesy row is the attendee: never the redeeming account's document, address or nationality.
          cpf: isCourtesyRow
            ? (r.attendeeCpf ?? r.attendeeForeignDocument ?? "")
            : (r.cpf ?? r.foreignDocument ?? ""),
          email: isCourtesyRow ? (r.attendeeEmail ?? r.email) : r.email,
          phone: isCourtesyRow ? (r.attendeePhone ?? r.phone) : r.phone,
          ticketId: r.ticketId,
          orderStatus,
          occupation: merged.occupation,
          partnerCompany: merged.partnerCompany,
          areaOfActivity: merged.areaOfActivity,
          address: isCourtesyRow ? (r.attendeeAddress ?? null) : (r.userAddress ?? null),
          isForeigner: (isCourtesyRow ? r.attendeeIsForeigner : r.userIsForeigner) === true,
          registrationAnswers: merged.answers,
          leadTag: r.leadTag ?? null,
          amntUsed: used,
          maxUses: maxU,
          checkedIn: used > 0,
          qrCodeUsed: Boolean(r.qrCodeUsed),
          hasQrCode: r.hasQrCode === true,
          checkedInAt: r.qrCodeUsedAt
            ? r.qrCodeUsedAt instanceof Date
              ? r.qrCodeUsedAt.toISOString()
              : new Date(r.qrCodeUsedAt as string).toISOString()
            : null,
        };
      });

      res.json({ data, total: data.length, registrationForm: event.registrationForm });
    } catch (error) {
      console.error("GET /api/admin/events/:eventId/participants:", error);
      res.status(500).json({ message: "Erro ao listar participantes" });
    }
  });

  app.get("/api/admin/events/:eventId/nps", authenticateToken, async (req: any, res) => {
    try {
      if (!req.user.isAdmin) {
        return res.status(403).json({ message: "Acesso negado. Apenas administradores." });
      }
      const parsed = z.string().uuid().safeParse(req.params.eventId);
      if (!parsed.success) {
        return res.status(400).json({ message: "eventId inválido" });
      }
      const eventId = parsed.data;
      const event = await storage.getEvent(eventId);
      if (!event) {
        return res.status(404).json({ message: "Evento não encontrado" });
      }
      const npsType = event.npsType ?? "cdpi_event";
      if (npsType === "cdpi_event") {
        const rows = await db
          .select()
          .from(npsCdpiEventResponses)
          .where(eq(npsCdpiEventResponses.eventId, eventId))
          .orderBy(desc(npsCdpiEventResponses.createdAt));
        return res.json({
          npsType,
          count: rows.length,
          rows: rows.map(cdpiEventResponseToExportRow),
        });
      }
      const rows = await db
        .select()
        .from(npsCdpiApoiandoResponses)
        .where(eq(npsCdpiApoiandoResponses.eventId, eventId))
        .orderBy(desc(npsCdpiApoiandoResponses.createdAt));
      return res.json({
        npsType,
        count: rows.length,
        rows: rows.map(cdpiApoiandoResponseToExportRow),
      });
    } catch (e) {
      console.error("GET /api/admin/events/:eventId/nps:", e);
      return res.status(500).json({ message: "Erro ao listar NPS" });
    }
  });

  app.get(
    "/api/admin/events/:eventId/mass-send-recipients",
    authenticateToken,
    async (req: any, res) => {
      try {
        if (!req.user.isAdmin) {
          return res.status(403).json({
            success: false,
            message: "Acesso negado. Apenas administradores.",
          });
        }
        const parsed = z.string().uuid().safeParse(req.params.eventId);
        if (!parsed.success) {
          return res
            .status(400)
            .json({ success: false, message: "eventId inválido" });
        }
        const eventId = parsed.data;
        const page = Math.max(1, parseInt(String(req.query.page), 10) || 1);
        const limit = 50;
        const offset = (page - 1) * limit;
        const searchRaw = String(req.query.search ?? "").trim();
        const search = searchRaw.slice(0, 120);
        const pattern = buildMassSendRecipientIlikePattern(search);

        const baseWhere = and(
          eq(courtesyLinks.eventId, eventId),
          isNotNull(courtesyLinks.recipientEmail),
          isNotNull(courtesyLinks.recipientName),
        );

        const whereClause =
          pattern == null
            ? baseWhere
            : and(
                baseWhere,
                or(
                  sql`${courtesyLinks.recipientName}::text ilike ${
                    pattern
                  } escape '\\'`,
                  sql`${courtesyLinks.recipientEmail}::text ilike ${
                    pattern
                  } escape '\\'`,
                )!,
              );

        const [totalRow] = await db
          .select({ c: count() })
          .from(courtesyLinks)
          .where(whereClause!);

        const total = totalRow?.c ?? 0;

        const links = await db
          .select()
          .from(courtesyLinks)
          .where(whereClause!)
          .orderBy(desc(courtesyLinks.createdAt))
          .limit(limit)
          .offset(offset);

        const data = links.map((link) => mapMassSendRecipientFromLink(link));
        const event = await storage.getEvent(eventId);
        const courtesyRedeemedCount = await storage.countPaidCourtesyRedeems(eventId);
        return res.json({
          data,
          total,
          courtesyLimit: event?.courtesyLimit ?? null,
          courtesyRedeemedCount,
        });
      } catch (error) {
        console.error("GET /api/admin/events/:eventId/mass-send-recipients:", error);
        return res.status(500).json({
          success: false,
          message: "Erro interno ao carregar envios de cortesia",
        });
      }
    },
  );

  app.patch(
    "/api/admin/events/:eventId/mass-send-recipients",
    authenticateToken,
    async (req: any, res) => {
      try {
        if (!req.user.isAdmin) {
          return res.status(403).json({
            success: false,
            message: "Acesso negado. Apenas administradores.",
          });
        }
        const parsed = z.string().uuid().safeParse(req.params.eventId);
        if (!parsed.success) {
          return res
            .status(400)
            .json({ success: false, message: "eventId inválido" });
        }
        const eventId = parsed.data;
        const bodyParsed = z
          .object({ isActive: z.boolean() })
          .safeParse(req.body);
        if (!bodyParsed.success) {
          return res.status(400).json({
            success: false,
            message: "Body inválido: informe { isActive: boolean }",
          });
        }
        if (
          bodyParsed.data.isActive &&
          (await courtesyCapBlocksActivation(eventId))
        ) {
          return res.status(400).json({
            success: false,
            error: COURTESY_LIMIT_REACHED,
          });
        }
        const massSendWhere = and(
          eq(courtesyLinks.eventId, eventId),
          isNotNull(courtesyLinks.recipientEmail),
          isNotNull(courtesyLinks.recipientName),
        );
        const updatedRows = await db
          .update(courtesyLinks)
          .set({
            isActive: bodyParsed.data.isActive,
            updatedAt: new Date(),
          })
          .where(massSendWhere!)
          .returning({ id: courtesyLinks.id });
        return res.json({ updated: updatedRows.length });
      } catch (error) {
        console.error(
          "PATCH /api/admin/events/:eventId/mass-send-recipients:",
          error,
        );
        return res.status(500).json({
          success: false,
          message: "Erro interno ao atualizar envios de cortesia",
        });
      }
    },
  );

  app.get(
    "/api/admin/events/:eventId/courtesy-links/:linkId/redemptions",
    authenticateToken,
    async (req: any, res) => {
      try {
        if (!req.user.isAdmin) {
          return res.status(403).json({
            success: false,
            message: "Acesso negado. Apenas administradores.",
          });
        }
        const eventParsed = z.string().uuid().safeParse(req.params.eventId);
        const parsed = z.string().uuid().safeParse(req.params.linkId);
        if (!eventParsed.success || !parsed.success) {
          return res
            .status(400)
            .json({ success: false, message: "eventId ou linkId inválido" });
        }
        const eventIdRoute = eventParsed.data;
        const linkId = parsed.data;

        const [link] = await db
          .select()
          .from(courtesyLinks)
          .where(eq(courtesyLinks.id, linkId));

        if (!link) {
          return res.status(404).json({
            success: false,
            message: "Link de cortesia não encontrado",
          });
        }
        if (link.eventId !== eventIdRoute) {
          return res.status(404).json({
            success: false,
            message: "Link de cortesia não encontrado",
          });
        }

        const event = await storage.getEvent(link.eventId);
        const eventTitle = event?.title ?? "—";

        const buyer = alias(users, "courtesy_buyer");

        const rows = await db
          .select({
            orderId: orders.id,
            orderStatus: orders.status,
            amntUsed: orders.amntUsed,
            maxUses: orders.maxUses,
            qrCodeUsedAt: orders.qrCodeUsedAt,
            orderCreatedAt: orders.createdAt,
            attName: courtesyAttendees.name,
            attEmail: courtesyAttendees.email,
            attCpf: courtesyAttendees.cpf,
            attPhone: courtesyAttendees.phone,
            uName: buyer.name,
            uEmail: buyer.email,
            uCpf: buyer.cpf,
            uPhone: buyer.phone,
          })
          .from(orders)
          .innerJoin(buyer, eq(orders.userId, buyer.id))
          .leftJoin(
            courtesyAttendees,
            eq(orders.courtesyAttendeeId, courtesyAttendees.id),
          )
          .where(
            and(
              eq(orders.courtesyLinkId, linkId),
              ne(orders.status, "cancelled"),
            ),
          )
          .orderBy(desc(orders.createdAt));

        const data = rows.map((r) => mapRedemptionRowFromOrder(r));

        return res.json({
          link: {
            id: link.id,
            code: link.code,
            eventId: link.eventId,
            eventTitle,
            recipientName: link.recipientName,
            recipientEmail: link.recipientEmail,
            ticketCount: link.ticketCount,
            usedCount: link.usedCount ?? 0,
          },
          data,
          total: data.length,
        });
      } catch (error) {
        console.error(
          "GET /api/admin/events/:eventId/courtesy-links/:linkId/redemptions:",
          error,
        );
        return res.status(500).json({
          success: false,
          message: "Erro interno ao carregar resgates",
        });
      }
    },
  );

  app.get(
    "/api/admin/events/:eventId/print-settings",
    authenticateToken,
    async (req: any, res) => {
      try {
        if (!req.user.isAdmin) {
          return res.status(403).json({ message: "Acesso negado" });
        }
        const parsed = z.string().uuid().safeParse(req.params.eventId);
        if (!parsed.success) {
          return res.status(400).json({ message: "eventId inválido" });
        }
        const eventId = parsed.data;
        const ev = await storage.getEvent(eventId);
        if (!ev) {
          return res.status(404).json({ message: "Evento não encontrado" });
        }
        const s = await storage.getEventPrintSetting(eventId);
        return res.json({ isEnabled: s.isEnabled, eventId });
      } catch (e) {
        console.error("GET /api/admin/events/:eventId/print-settings:", e);
        return res.status(500).json({ message: "Erro ao carregar configuração" });
      }
    },
  );

  app.patch(
    "/api/admin/events/:eventId/print-settings",
    authenticateToken,
    async (req: any, res) => {
      try {
        if (!req.user.isAdmin) {
          return res.status(403).json({ message: "Acesso negado" });
        }
        const parsed = z.string().uuid().safeParse(req.params.eventId);
        if (!parsed.success) {
          return res.status(400).json({ message: "eventId inválido" });
        }
        const eventId = parsed.data;
        const ev = await storage.getEvent(eventId);
        if (!ev) {
          return res.status(404).json({ message: "Evento não encontrado" });
        }
        const body = z
          .object({ isEnabled: z.boolean() })
          .safeParse(req.body);
        if (!body.success) {
          return res
            .status(400)
            .json({ message: "Body inválido: informe { isEnabled: boolean }" });
        }
        await storage.upsertEventPrintSetting(
          eventId,
          body.data.isEnabled,
          req.user.id,
        );
        return res.json({ isEnabled: body.data.isEnabled, eventId });
      } catch (e) {
        console.error("PATCH /api/admin/events/:eventId/print-settings:", e);
        return res
          .status(500)
          .json({ message: "Erro ao salvar configuração de impressão" });
      }
    },
  );

  app.get(
    "/api/admin/events/:eventId/print-history",
    authenticateToken,
    async (req: any, res) => {
      try {
        if (!req.user.isAdmin) {
          return res.status(403).json({ message: "Acesso negado" });
        }
        const parsed = z.string().uuid().safeParse(req.params.eventId);
        if (!parsed.success) {
          return res.status(400).json({ message: "eventId inválido" });
        }
        const eventId = parsed.data;
        const ev = await storage.getEvent(eventId);
        if (!ev) {
          return res.status(404).json({ message: "Evento não encontrado" });
        }
        const limit = Math.min(
          200,
          Math.max(1, parseInt(String(req.query.limit), 10) || 100),
        );
        const list = await storage.listPrintJobsForEvent(eventId, limit);
        const data = list.map((j) => ({
          id: j.id,
          orderId: j.orderId,
          displayName: j.displayName,
          companyLine: j.companyLine ?? null,
          status: j.status,
          attempts: j.attempts,
          lastErrorCode: j.lastErrorCode,
          lastErrorMessage: j.lastErrorMessage,
          createdAt: j.createdAt
            ? j.createdAt instanceof Date
              ? j.createdAt.toISOString()
              : new Date(String(j.createdAt)).toISOString()
            : null,
          completedAt: j.completedAt
            ? j.completedAt instanceof Date
              ? j.completedAt.toISOString()
              : new Date(String(j.completedAt)).toISOString()
            : null,
        }));
        return res.json({ data, total: data.length });
      } catch (e) {
        console.error("GET /api/admin/events/:eventId/print-history:", e);
        return res.status(500).json({ message: "Erro ao carregar histórico" });
      }
    },
  );

  app.get("/api/admin/events/:eventId/commercial-sales", authenticateToken, async (req: any, res) => {
    try {
      if (!req.user.isAdmin) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      const parsed = z.string().uuid().safeParse(req.params.eventId);
      if (!parsed.success) {
        return res.status(400).json({ error: "eventId inválido" });
      }
      const eventId = parsed.data;

      const event = await storage.getEvent(eventId);
      if (!event) {
        return res.status(404).json({ error: "Event not found" });
      }

      const sellers = alias(users, "sellers");

      const rows = await db
        .select({
          id: orders.id,
          status: orders.status,
          paymentMethod: orders.paymentMethod,
          buyerName: users.name,
          cpf: orders.cpf,
          foreignDocument: orders.foreignDocument,
          buyerEmail: users.email,
          buyerPhone: users.phone,
          courtesyAttendeeId: orders.courtesyAttendeeId,
          attendeeName: courtesyAttendees.name,
          attendeeCpf: courtesyAttendees.cpf,
          attendeeForeignDocument: courtesyAttendees.foreignDocument,
          attendeeEmail: courtesyAttendees.email,
          attendeePhone: courtesyAttendees.phone,
          sellerName: sellers.name,
          courtesyLinkId: orders.courtesyLinkId,
          createdAt: orders.createdAt,
        })
        .from(orders)
        .innerJoin(users, eq(orders.userId, users.id))
        .leftJoin(courtesyAttendees, eq(orders.courtesyAttendeeId, courtesyAttendees.id))
        .leftJoin(courtesyLinks, eq(orders.courtesyLinkId, courtesyLinks.id))
        .leftJoin(sellers, eq(courtesyLinks.createdBy, sellers.id))
        .where(
          and(
            eq(orders.eventId, eventId),
            // Paid commercial sales only — free cortesia / resgates vanishes from this list
            inArray(orders.status, ["pending", "paid"]),
            ne(orders.paymentMethod, "courtesy"),
            gt(orders.amount, "0"),
          ),
        )
        .orderBy(desc(orders.createdAt));

      const data = mapCommercialSales(rows);
      res.json(data);
    } catch (error) {
      console.error("GET /api/admin/events/:eventId/commercial-sales:", error);
      res.status(500).json({ error: "Erro ao carregar dados de vendas" });
    }
  });

  /** Lookup by promo code — query `code` required (admins only). */
  app.get("/api/admin/courtesy-links", authenticateToken, async (req: any, res) => {
    try {
      if (!req.user.isAdmin) {
        return res.status(403).json({ message: "Acesso negado. Apenas administradores." });
      }
      let raw = typeof req.query.code === "string" ? req.query.code : "";
      try {
        raw = decodeURIComponent(raw.trim());
      } catch {
        return res.status(400).json({ error: "Código inválido" });
      }
      const code = raw.trim();
      if (!code) {
        return res.status(400).json({ error: "Informe o parâmetro code na query string" });
      }

      const link = await storage.getCourtesyLinkByCode(code);
      if (!link) {
        return res.status(404).json({ error: "Link de cortesia não encontrado" });
      }

      const event = await storage.getEvent(link.eventId);
      const courtesyRedeemedCount = await storage.countPaidCourtesyRedeems(link.eventId);
      res.json({
        link: {
          id: link.id,
          code: link.code,
          eventId: link.eventId,
          ticketCount: link.ticketCount,
          usedCount: link.usedCount ?? 0,
          isActive: link.isActive,
        },
        eventTitle: event?.title ?? null,
        courtesyLimit: event?.courtesyLimit ?? null,
        courtesyRedeemedCount,
      });
    } catch (error) {
      console.error("GET /api/admin/courtesy-links:", error);
      res.status(500).json({ error: "Erro ao buscar link de cortesia" });
    }
  });

  app.patch(
    "/api/admin/events/:eventId/courtesy-links/:linkId",
    authenticateToken,
    async (req: any, res) => {
    try {
      if (!req.user.isAdmin) {
        return res.status(403).json({ message: "Acesso negado. Apenas administradores." });
      }
      const eventIdParsed = z.string().uuid().safeParse(req.params.eventId);
      const linkIdParsed = z.string().uuid().safeParse(req.params.linkId);
      if (!eventIdParsed.success || !linkIdParsed.success) {
        return res.status(400).json({ error: "eventId ou linkId inválido" });
      }
      const eventId = eventIdParsed.data;
      const id = linkIdParsed.data;

      const [existingLink] = await db
        .select()
        .from(courtesyLinks)
        .where(eq(courtesyLinks.id, id));
      if (!existingLink) {
        return res.status(404).json({ error: "Link de cortesia não encontrado" });
      }
      if (existingLink.eventId !== eventId) {
        return res.status(404).json({ error: "Link de cortesia não encontrado" });
      }

      const bodyParsed = z
        .object({
          ticketCount: z.coerce.number().optional(),
          isActive: z.boolean().optional(),
        })
        .strict()
        .safeParse(req.body);
      if (!bodyParsed.success) {
        return res.status(400).json({ error: "Payload inválido" });
      }

      const ticketCountRaw = bodyParsed.data.ticketCount;
      const isActive = bodyParsed.data.isActive;

      if (
        isActive === true &&
        (await courtesyCapBlocksActivation(eventId))
      ) {
        return res.status(400).json({ error: COURTESY_LIMIT_REACHED });
      }

      if (ticketCountRaw === undefined && isActive === undefined) {
        return res.status(400).json({
          error: "Informe ao menos ticketCount ou isActive",
        });
      }

      if (ticketCountRaw !== undefined && !Number.isInteger(ticketCountRaw)) {
        return res.status(400).json({ error: "Informe um limite inteiro válido." });
      }

      try {
        let updated:
          | Awaited<ReturnType<typeof storage.updateCourtesyLinkTicketCount>>
          | NonNullable<Awaited<ReturnType<typeof storage.updateCourtesyLink>>>
          | undefined;

        if (ticketCountRaw !== undefined) {
          updated = await storage.updateCourtesyLinkTicketCount(id, ticketCountRaw);
        }
        if (isActive !== undefined) {
          const withActive = await storage.updateCourtesyLink(id, { isActive });
          if (!withActive) {
            return res.status(404).json({ error: "Link de cortesia não encontrado" });
          }
          updated = withActive;
        }

        if (!updated) {
          return res.status(404).json({ error: "Link de cortesia não encontrado" });
        }

        res.json({
          link: {
            id: updated.id,
            code: updated.code,
            eventId: updated.eventId,
            ticketCount: updated.ticketCount,
            usedCount: updated.usedCount ?? 0,
            isActive: updated.isActive,
          },
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : "Erro ao atualizar";
        if (msg === "LINK_NOT_FOUND") {
          return res.status(404).json({ error: "Link de cortesia não encontrado" });
        }
        return res.status(400).json({ error: msg });
      }
    } catch (error) {
      console.error("PATCH /api/admin/events/:eventId/courtesy-links/:linkId:", error);
      res.status(500).json({ error: "Erro ao atualizar link de cortesia" });
    }
  });

  app.post("/api/admin/tickets/:ticketId/check-in", authenticateToken, async (req: any, res) => {
    try {
      if (!req.user.isAdmin) {
        return res.status(403).json({ message: "Acesso negado. Apenas administradores." });
      }
      const parsed = z.string().uuid().safeParse(req.params.ticketId);
      if (!parsed.success) {
        return res.status(400).json({ message: "ticketId inválido" });
      }
      const ticketId = parsed.data;

      const order = await storage.getOrder(ticketId);
      if (!order) {
        return res.status(404).json({ error: "Ticket not found" });
      }

      if (order.status === "cancelled") {
        return res.status(400).json({
          error: "Ingresso Cancelado",
          message: "Ingresso Cancelado",
        });
      }

      if (order.status !== "paid") {
        return res.status(400).json({ error: "Ticket not valid for check-in" });
      }

      const maxUses = order.maxUses ?? 1;
      const used = order.amntUsed ?? 0;
      if (used >= maxUses) {
        return res.status(409).json({
          error: "Already checked in",
          checkedInAt: order.qrCodeUsedAt
            ? order.qrCodeUsedAt instanceof Date
              ? order.qrCodeUsedAt.toISOString()
              : new Date(order.qrCodeUsedAt as string).toISOString()
            : null,
        });
      }

      // Mirrors /api/verify-ticket DB update; manual admin override.
      const now = new Date();
      const newUsed = used + 1;
      await storage.updateOrder(ticketId, {
        qrCodeUsed: true,
        qrCodeUsedAt: now,
        amntUsed: newUsed,
      });

      const displayName = await enqueueEventPrintIfEnabled(order);

      res.json({
        success: true,
        checkedInAt: now.toISOString(),
        amntUsed: newUsed,
        maxUses,
        checkedIn: newUsed > 0,
        userName: displayName,
      });
    } catch (error) {
      console.error("POST /api/admin/tickets/:ticketId/check-in:", error);
      res.status(500).json({ message: "Erro ao registrar presença" });
    }
  });

  app.post("/api/admin/orders/:id/cancel", authenticateToken, async (req: any, res) => {
    try {
      if (!req.user.isAdmin) {
        return res.status(403).json({
          success: false,
          message: "Acesso negado. Apenas administradores.",
        });
      }
      const parsed = z.string().uuid().safeParse(req.params.id);
      if (!parsed.success) {
        return res.status(400).json({ success: false, message: "orderId inválido" });
      }
      const orderId = parsed.data;

      const result = await executeOrderCancel(orderId, { actor: "admin" });
      if (!result.ok) {
        if (result.code === "not_found") {
          return res.status(404).json({
            success: false,
            message: "Pedido não encontrado.",
          });
        }
        if (result.code === "already_cancelled") {
          return res.status(409).json({
            success: false,
            message: "Este ingresso já está cancelado.",
          });
        }
        if (result.code === "invalid_status") {
          return res.status(400).json({
            success: false,
            message: `Não é possível cancelar um pedido com status: ${result.status}`,
          });
        }
        if (result.code === "forbidden") {
          return res.status(403).json({
            success: false,
            message: "Acesso negado.",
          });
        }
        if (result.code === "asaas_unavailable") {
          return res.status(409).json({ success: false, message: ASAAS_CANCEL_UNAVAILABLE_MESSAGE });
        }
        return res.status(400).json({ success: false, message: "Não foi possível cancelar o pedido." });
      }

      res.json({
        success: true,
        message: result.message,
      });
    } catch (error) {
      console.error("POST /api/admin/orders/:id/cancel:", error);
      res.status(500).json({
        success: false,
        message: "Erro interno ao cancelar inscrição",
      });
    }
  });

  app.post(
    "/api/admin/orders/:id/mark-paid-external",
    authenticateToken,
    async (req: any, res) => {
      try {
        if (!req.user.isAdmin) {
          return res.status(403).json({
            success: false,
            message: "Acesso negado. Apenas administradores.",
          });
        }
        const parsed = z.string().uuid().safeParse(req.params.id);
        if (!parsed.success) {
          return res
            .status(400)
            .json({ success: false, message: "orderId inválido" });
        }
        const orderId = parsed.data;
        const order = await storage.getOrder(orderId);
        if (!order) {
          return res.status(404).json({
            success: false,
            message: "Pedido não encontrado.",
          });
        }
        if (order.paymentMethod !== "credit_card") {
          return res.status(400).json({
            success: false,
            message:
              "Ação disponível somente para pedidos criados com cartão de crédito.",
          });
        }
        const result = await finalizeOrderPaidLikeWebhook(order, {
          billingType: "CREDIT_CARD",
          value: Number.parseFloat(String(order.amount)),
        }, { duplicatePolicy: "reject_only" });
        if (!result.ok) {
          if (result.code === "already_paid") {
            return res.status(409).json({
              success: false,
              message: "Este pedido já está pago.",
            });
          }
          if (result.code === "duplicate_other_paid") {
            return res.status(409).json({
              success: false,
              message:
                "Já existe inscrição paga para este CPF neste evento. Não é possível confirmar um segundo ingresso.",
            });
          }
          return res.status(400).json({
            success: false,
            message: `Não é possível confirmar pagamento: status do pedido inválido (${order.status}).`,
          });
        }
        res.json({
          success: true,
          message:
            "Pagamento registrado. O participante receberá o e-mail de confirmação com o QR Code.",
        });
      } catch (error) {
        console.error("POST /api/admin/orders/:id/mark-paid-external:", error);
        res.status(500).json({
          success: false,
          message: "Erro interno ao confirmar pagamento",
        });
      }
    },
  );

  app.post("/api/admin/orders/:id/undo-check-in", authenticateToken, async (req: any, res) => {
    try {
      if (!req.user.isAdmin) {
        return res.status(403).json({ message: "Acesso negado. Apenas administradores." });
      }
      const parsed = z.string().uuid().safeParse(req.params.id);
      if (!parsed.success) {
        return res.status(400).json({ error: "orderId inválido" });
      }
      const orderId = parsed.data;

      const updated = await storage.undoOrderCheckIn(orderId);
      const amntUsed = updated.amntUsed ?? 0;
      const maxUses = updated.maxUses ?? 1;
      res.json({
        success: true,
        message: "Presença desmarcada com sucesso.",
        data: {
          checkedIn: amntUsed > 0,
          amntUsed,
          maxUses,
          qrCodeUsed: Boolean(updated.qrCodeUsed),
        },
      });
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : "Erro ao desmarcar presença";
      console.error("POST /api/admin/orders/:id/undo-check-in:", error);
      if (msg === "Pedido não encontrado") {
        return res.status(400).json({ error: msg });
      }
      if (
        msg === "Não é possível alterar presença de ingresso cancelado" ||
        msg === "Este ingresso não possui check-in para ser desmarcado"
      ) {
        return res.status(400).json({ error: msg });
      }
      res.status(400).json({ error: msg });
    }
  });

  const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

  app.post(
    "/api/admin/events/:eventId/certificate-template",
    authenticateToken,
    upload.single("file"),
    async (req: any, res) => {
      try {
        if (!req.user.isAdmin) {
          return res.status(403).json({ message: "Acesso negado. Apenas administradores." });
        }
        const idParsed = z.string().uuid().safeParse(req.params.eventId);
        if (!idParsed.success) {
          return res.status(400).json({ message: "eventId inválido" });
        }
        const eventIdCert = idParsed.data;
        const file = req.file as { buffer: Buffer; originalname?: string; mimetype: string } | undefined;
        if (!file?.buffer) {
          return res.status(400).json({ message: "Envie um arquivo .docx" });
        }
        const extOk = file.originalname?.toLowerCase().endsWith(".docx") ?? false;
        const mimeOk = file.mimetype === DOCX_MIME;
        if (!extOk && !mimeOk) {
          return res.status(400).json({ message: "Apenas arquivos .docx são permitidos" });
        }

        const event = await storage.getEvent(eventIdCert);
        if (!event) {
          return res.status(404).json({ message: "Evento não encontrado" });
        }

        const key = `certificate-templates/${eventIdCert}/${randomUUID()}.docx`;
        const certificateTemplateUrl = await s3Service.uploadBuffer(
          file.buffer,
          key,
          DOCX_MIME,
        );

        const updated = await storage.updateEvent(eventIdCert, { certificateTemplateUrl });
        if (!updated) {
          return res.status(500).json({ message: "Erro ao salvar URL do template" });
        }

        res.status(201).json({ event: updated, certificateTemplateUrl });
      } catch (error) {
        console.error("POST /api/admin/events/:eventId/certificate-template error:", error);
        res.status(500).json({ message: "Erro ao enviar template" });
      }
    },
  );

  // Orders routes
  app.post("/api/orders", authenticateTokenOrGuest, guestCheckoutLimiter, cardAttemptIpLimiter, cardAttemptEmailLimiter, async (req: any, res) => {
    try {
      const { eventId, paymentMethod, promoCode } = req.body ?? {};
      // ADR-018: unknown or junk value is a plain "no tag", never an error.
      const leadTag = parseLeadTag(req.body?.leadTag);

      // ADR-017: a guest solves the challenge, and so does every card submit (also with a session):
      // the inline card form is the card-testing surface.
      if (
        (!req.user || paymentMethod === "credit_card") &&
        !(await verifyTurnstile(req.body?.turnstileToken, req.ip))
      ) {
        res.locals.cardTurnstileFailed = paymentMethod === "credit_card";
        return res.status(403).json(TURNSTILE_FAILED_BODY);
      }

      if (
        paymentMethod !== "pix" &&
        paymentMethod !== "credit_card" &&
        paymentMethod !== "boleto"
      ) {
        return res.status(400).json({ message: "Método de pagamento inválido." });
      }

      const event = await storage.getEvent(eventId);
      if (!event) {
        return res.status(404).json({ message: "Evento não encontrado" });
      }

      // Free/paid and sales-open are decided from the stored event row, never
      // from the client. A free event must not create an Asaas charge, and a
      // sales-closed event must not accept new purchases.
      const purchaseCheck = checkPaidPurchaseAllowed(event);
      if (!purchaseCheck.ok) {
        return res
          .status(salesBlockedStatus(purchaseCheck.reason))
          .json({ message: salesBlockedMessage(purchaseCheck.reason) });
      }

      // A session keeps its old check order; a guest's checks that need no row all run before
      // the resolver, which is the first thing that writes for a stranger (ADR-017).
      if (req.user && foreignPaidCheckoutBlocked(req.user)) {
        return res
          .status(403)
          .json({ code: FOREIGN_PAID_UNAVAILABLE_CODE, message: FOREIGN_PAID_UNAVAILABLE_MESSAGE });
      }

      // Calculate total amount (event price + convenience fee)
      let finalPrice = parseFloat(event.price);
      let promoLinkId: string | null = null;
      
      if (promoCode) {
        const link = await storage.getCourtesyLinkByCode(promoCode);
        const remainingUses = link ? link.ticketCount - (link.usedCount || 0) : 0;

        // It correctly checks for an overridePrice to apply the discount
        if (link && link.isActive && remainingUses > 0 && link.overridePrice) {
          finalPrice = parseFloat(link.overridePrice);
          promoLinkId = link.id;
        } else {
          return res.status(400).json({ message: "Código promocional inválido ou esgotado." });
        }
      }
      
      const totalAmount = computeOrderTotal(event, finalPrice);

      // Foreigners pay by card only. A session is judged on its account; a guest on what they
      // typed (when foreign paid checkout is blocked the resolver answers 403 first).
      const foreignBuyer = req.user
        ? req.user.isForeigner === true
        : req.body?.buyer?.isForeigner === true && !foreignPaidCheckoutBlocked({ isForeigner: true });
      if (paymentMethod !== "credit_card" && foreignBuyer) {
        return res.status(400).json({
          message: "Estrangeiros pagam apenas com cartão de crédito internacional, sem PIX, boleto ou parcelamento.",
        });
      }

      // Brazilian card: validated before the registration answers, the resolver and any write.
      // A foreigner's card fields are ignored (hosted invoice), also when foreign paid checkout is
      // off and the resolver answers 403 below. Never says which field failed.
      const typedForeigner = req.user ? req.user.isForeigner === true : req.body?.buyer?.isForeigner === true;
      const inlineCard = paymentMethod === "credit_card" && !typedForeigner;
      const cardInput = inlineCard ? parseCardPayment(req.body) : null;
      if (inlineCard && !cardInput?.ok) {
        return res
          .status(400)
          .json({ code: "invalid_card", message: "Confira os dados do cartão e do titular." });
      }

      // Old bundles send no answers: the legacy questions fall back to the account's profile.
      // A guest has no profile (the row, if any, is not theirs to read), so their answers can be
      // checked before the resolver writes anything.
      const resolveAnswers = (profile: typeof req.user | null) =>
        resolveRegistrationAnswers({
          fields: event.registrationForm,
          body: withLegacyProfileAnswers(event.registrationForm, req.body ?? {}, profile),
        });
      let registration = req.user ? null : resolveAnswers(null);
      if (registration && !registration.ok) {
        return registrationAnswersFailure(res, req.body, registration.message);
      }

      // Session: the account's own document. Guest: only what they typed (ADR-017). A paid event
      // always needs the document (Asaas cpfCnpj); in-person also the address.
      const resolved = await resolveCheckoutBuyer({
        sessionUser: req.user,
        buyer: req.body?.buyer,
        event,
        paid: true,
      });
      if (!resolved.ok) {
        return res.status(resolved.status).json(resolved.body);
      }
      const { user: buyer, identity, placedAsGuest } = resolved;
      const userId = buyer.id;
      const isForeigner = identity.isForeigner;
      // A guest's Asaas contact is what they typed, never what an existing row holds.
      const contactName = resolved.contact?.name ?? buyer.name;
      const contactPhone = resolved.contact?.phone ?? buyer.phone;
      registration ??= resolveAnswers(buyer);
      if (!registration.ok) {
        return registrationAnswersFailure(res, req.body, registration.message);
      }

      // Early answer for a holder who already has a confirmed ticket (a guest cannot know).
      const alreadyRegistered = await storage.isAlreadyRegisteredForEvent({
        eventId,
        userId,
        cpf: identity.cpf,
        foreignDocument: identity.foreignDocument,
        email: buyer.email ?? null,
      });
      if (alreadyRegistered) {
        return res
          .status(409)
          .json({ message: "Você já possui inscrição confirmada para este evento." });
      }

      // Cap on open charges per buyer and event, before any Asaas call. Guest-made and
      // session-made orders are counted apart, so a stranger typing an e-mail cannot use up
      // the account owner's own cap.
      const pendingOrders = await storage.countPendingOrdersSince({
        userId,
        eventId,
        since: new Date(Date.now() - PENDING_ORDERS_WINDOW_MS),
        placedAsGuest,
      });
      if (pendingOrders >= MAX_PENDING_ORDERS) {
        return res.status(429).json({
          code: "too_many_pending_orders",
          message:
            "Você já tem pagamentos pendentes para este evento. Conclua um deles ou tente de novo em 30 minutos.",
        });
      }

      // Create order. Paid checkout stays pending; the label is stored now.
      const order = await storage.createOrder({
        userId,
        eventId,
        cpf: identity.cpf,
        foreignDocument: identity.foreignDocument,
        paymentMethod,
        amount: totalAmount.toString(),
        status: "pending",
        courtesyLinkId: promoLinkId,
        registrationAnswers: registration.answers,
        placedAsGuest,
        leadTag,
      });

      // Set as soon as the card charge request returns, whatever it holds: from then on the order
      // is never deleted. `cardPayment` is what Asaas answered, for the response of a kept order.
      let chargeAnswered = false;
      let cardChargeId: string | null = null;
      let cardPayment: { id: string; status: string; value: number } | null = null;
      let cardInstallmentCount = 1;

      // Create payment with Asaas
      try {
        if (inlineCard && cardInput?.ok) {
          const { card, cardHolder, installmentCount } = cardInput.value;
          cardInstallmentCount = installmentCount;
          const dueDate = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
          const phoneDigits = contactPhone?.replace(/\D/g, '') || '';

          // The QR goes in before the charge: a webhook can reach us before the Asaas answer, and
          // its finalize sends the ticket e-mail, which needs the QR.
          if (!isOnlineEvent(event)) {
            const qrCodeData = await qrCodeService.generateQRCode({
              orderId: order.id,
              eventId: event.id,
              userId: userId,
            });
            await storage.updateOrder(order.id, { qrCodeData });
          }

          const payment = await asaasService.createCardPayment({
            customer: {
              name: contactName,
              email: buyer.email,
              cpfCnpj: identity.cpf!.replace(/\D/g, ''),
              phone: phoneDigits,
            },
            reuseCustomer: !placedAsGuest,
            value: totalAmount,
            dueDate,
            installmentCount,
            description: `Ingresso para ${event.title}`,
            externalReference: order.id,
            card,
            holder: {
              name: cardHolder.name,
              email: buyer.email,
              cpfCnpj: cardHolder.cpf,
              postalCode: cardHolder.postalCode,
              addressNumber: cardHolder.addressNumber,
              phone: phoneDigits,
            },
            remoteIp: req.ip,
          });

          chargeAnswered = true;
          cardChargeId = payment.id;
          cardPayment = payment;
          await storage.updateOrder(order.id, { asaasPaymentId: payment.id });

          // Approved on the spot: same path as the webhook (idempotent, one ticket e-mail).
          // AWAITING_RISK_ANALYSIS and the rest stay pending for the webhook / check-status.
          if (payment.status === "CONFIRMED" || payment.status === "RECEIVED") {
            const fresh = await storage.getOrder(order.id);
            if (fresh) {
              try {
                const outcome = await finalizeOrderPaidLikeWebhook(fresh, {
                  billingType: "CREDIT_CARD",
                  value: payment.value,
                  paymentId: payment.id,
                  installment: payment.installment,
                });
                if (!outcome.ok && outcome.code === "duplicate_other_paid") {
                  return res
                    .status(409)
                    .json({ message: "Você já possui inscrição confirmada para este evento." });
                }
              } catch {
                // The webhook recovers it; the order id is the only thing worth logging.
                console.error(`Inline card finalize failed (order ${order.id})`);
              }
            }
          }

          const finalOrder = await storage.getOrder(order.id);
          return res.status(201).json({
            order: finalOrder ? guestSafeOrder(withoutBuyerAnswers(finalOrder), placedAsGuest) : finalOrder,
            // Key order matters: the request logger cuts the body at 80 characters.
            ...(placedAsGuest ? { orderAccessToken: signOrderAccessToken(order.id) } : {}),
            payment: {
              id: payment.id,
              status: payment.status,
              value: payment.value,
              installmentCount,
            },
          });
        }

        // A card order of a Brazilian buyer is charged inline above; failing loudly here keeps a
        // future change from issuing a boleto for it.
        if (paymentMethod === "credit_card" && !isForeigner) {
          throw new Error("inline card path skipped");
        }

        const paymentData = isForeigner
          ? await asaasService.createForeignCardPayment({
              name: contactName,
              email: buyer.email,
              phone: contactPhone?.replace(/\D/g, '') || '',
              userId,
              value: totalAmount,
              dueDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
              description: `Ingresso para ${event.title}`,
              orderExternalReference: order.id,
              reuseCustomer: !placedAsGuest,
            })
          : await asaasService.createPayment({
          customer: {
            name: contactName,
            email: buyer.email,
            cpfCnpj: identity.cpf!.replace(/\D/g, ''),
            phone: contactPhone?.replace(/\D/g, '') || '',
          },
          billingType: paymentMethod === "pix" ? "PIX" : "BOLETO",
          value: totalAmount,
          dueDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), // 7 days from now
          description: `Ingresso para ${event.title}`,
          externalReference: order.id,
        });

        // Update order with payment ID
        await storage.updateOrder(order.id, {
          asaasPaymentId: paymentData.id,
        });

        let updatedOrder = await storage.getOrder(order.id);

        if (!isOnlineEvent(event)) {
          const qrCodeData = await qrCodeService.generateQRCode({
            orderId: order.id,
            eventId: event.id,
            userId: userId,
          });

          updatedOrder = await storage.updateOrder(order.id, {
            qrCodeData,
          });
        }

        // Prepare response with payment details
        const response: any = {
          order: updatedOrder ? guestSafeOrder(withoutBuyerAnswers(updatedOrder), placedAsGuest) : updatedOrder,
          // Key order matters: the request logger cuts the body at 80 characters, so the
          // token must come right after the order id. Proof of purchase for check-status.
          ...(placedAsGuest ? { orderAccessToken: signOrderAccessToken(order.id) } : {}),
          payment: {
            id: paymentData.id,
            link: paymentData.paymentLink,
            paymentLink: paymentData.paymentLink,
            status: paymentData.status,
            value: paymentData.value,
          }
        };

        if (paymentMethod === "credit_card" && paymentData.paymentLink) {
          try {
            await emailService.sendCardPaymentLinkEmail(buyer.email, {
              userName: buyer.name,
              eventTitle: event.title,
              paymentUrl: paymentData.paymentLink,
              isOnline: isOnlineEvent(event),
            });
          } catch (emailErr) {
            console.error("Erro ao enviar e-mail com link de pagamento:", emailErr);
          }
        }

        // Add payment method specific data
        if (paymentMethod === 'pix' && paymentData.pixTransaction) {
          response.payment.pixQrCode = paymentData.pixTransaction.qrCode.encodedImage;
          response.payment.pixPayload = paymentData.pixTransaction.qrCode.payload;
          response.payment.pixExpiration = paymentData.pixTransaction.expirationDate;
        } else if (paymentMethod === 'boleto' && paymentData.bankSlipUrl) {
          response.payment.boletoUrl = paymentData.bankSlipUrl;
        }

        res.status(201).json(response);
      } catch (paymentError) {
        // Once the card charge request was sent and may exist (an unknown outcome, or a step after
        // Asaas answered) the order is kept: the webhook matches it by externalReference. A decline,
        // or any failure before the charge request (customer, QR), deletes it, like PIX/boleto.
        if (chargeAnswered || paymentError instanceof CardChargeOutcomeUnknownError) {
          if (chargeAnswered) {
            // Name and driver code only: messages of driver errors can embed query params (buyer PII).
            const errName = paymentError instanceof Error ? paymentError.name : typeof paymentError;
            const errCode = (paymentError as { code?: unknown } | null)?.code;
            console.error(
              `Card order step failed after the charge (order ${order.id}, payment ${cardChargeId ?? "unknown"}): ${errName}${typeof errCode === "string" ? ` ${errCode}` : ""}`,
            );
          } else {
            console.error(`Card payment outcome unknown (order ${order.id})`);
          }
          // The token is a convenience for the guest: if signing it is what failed, answer without it.
          const tokenFields = () => {
            if (!placedAsGuest) return {};
            try {
              return { orderAccessToken: signOrderAccessToken(order.id) };
            } catch {
              return {};
            }
          };
          let keptOrder: Awaited<ReturnType<typeof storage.getOrder>> | undefined;
          try {
            keptOrder = await storage.getOrder(order.id);
          } catch {
            keptOrder = undefined;
          }
          if (keptOrder?.status === "paid") {
            try {
              return res.status(201).json({
                order: guestSafeOrder(withoutBuyerAnswers(keptOrder), placedAsGuest),
                // Key order matters: the request logger cuts the body at 80 characters.
                ...tokenFields(),
                payment: {
                  id: cardPayment?.id ?? keptOrder.asaasPaymentId ?? cardChargeId,
                  status: cardPayment?.status ?? "CONFIRMED",
                  value: cardPayment?.value ?? Number((totalAmount / cardInstallmentCount).toFixed(2)),
                  installmentCount: cardInstallmentCount,
                },
              });
            } catch {
              // Falls through to the pending-confirmation answer.
            }
          }
          return res.status(202).json({
            code: "payment_pending_confirmation",
            message:
              "Não conseguimos confirmar seu pagamento agora. Não pague de novo: se a cobrança for aprovada, você recebe o ingresso por e-mail.",
            order: { id: order.id },
            ...tokenFields(),
          });
        }
        console.error(`Payment creation error (order ${order.id}):`, paymentError);
        // Delete the order if payment creation fails
        await storage.deleteOrder(order.id);
        const failure = checkoutPaymentErrorResponse(paymentError);
        res.status(failure.status).json(failure.body);
      }
    } catch (error) {
      console.error("Create order error:", error);
      res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  /**
   * Free inscription ("Evento Grátis"). No payment step and no Asaas call at
   * all: the logged-in user confirms, we create a paid, zero-value order and
   * send the QR ticket e-mail.
   *
   * The event must actually be free in the DB. The client cannot make a paid
   * event free by calling this route.
   */
  app.post("/api/events/:id/subscribe", authenticateTokenOrGuest, guestCheckoutLimiter, async (req: any, res) => {
    try {
      // ADR-017: no session = guest checkout, which must pass the Turnstile challenge.
      if (!req.user && !(await verifyTurnstile(req.body?.turnstileToken, req.ip))) {
        return res.status(403).json(TURNSTILE_FAILED_BODY);
      }

      const parsedId = z.string().uuid().safeParse(req.params.id);
      if (!parsedId.success) {
        return res.status(400).json({ message: "Evento inválido" });
      }
      const eventId = parsedId.data;

      const event = await storage.getEvent(eventId);
      if (!event) {
        return res.status(404).json({ message: "Evento não encontrado" });
      }

      // Authoritative free/paid + sales-closed gate.
      const check = checkFreeSubscriptionAllowed(event);
      if (!check.ok) {
        return res
          .status(salesBlockedStatus(check.reason))
          .json({ message: salesBlockedMessage(check.reason) });
      }

      // A guest has no profile (the row, if any, is not theirs to read), so their answers are
      // checked before the resolver writes anything. A session keeps today's order.
      const resolveAnswers = (profile: typeof req.user | null) =>
        resolveRegistrationAnswers({
          fields: event.registrationForm,
          body: withLegacyProfileAnswers(event.registrationForm, req.body ?? {}, profile),
        });
      let registration = req.user ? null : resolveAnswers(null);
      if (registration && !registration.ok) {
        return registrationAnswersFailure(res, req.body, registration.message);
      }

      // In-person needs document + address; free online needs neither.
      const resolved = await resolveCheckoutBuyer({
        sessionUser: req.user,
        buyer: req.body?.buyer,
        event,
        paid: false,
      });
      if (!resolved.ok) {
        return res.status(resolved.status).json(resolved.body);
      }
      const { user: buyer, identity, placedAsGuest } = resolved;
      const userId = buyer.id;
      const { cpf, foreignDocument } = identity;

      // Early answer for the common case; createFreeSubscription re-checks under a lock.
      const alreadyRegistered = await storage.isAlreadyRegisteredForEvent({
        eventId,
        userId,
        cpf,
        foreignDocument,
        email: buyer.email ?? null,
      });
      if (alreadyRegistered) {
        return res
          .status(409)
          .json({ message: "Você já possui inscrição confirmada para este evento." });
      }

      // Old bundles send no answers: the legacy questions fall back to the account's profile.
      registration ??= resolveAnswers(buyer);
      if (!registration.ok) {
        return registrationAnswersFailure(res, req.body, registration.message);
      }

      // Free inscription is immediately confirmed: there is nothing to pay.
      // The duplicate check and the insert are one locked step: concurrent
      // requests of the same holder cannot both pass the check.
      const created = await storage.createFreeSubscription({
        holder: { userId, cpf, foreignDocument, email: buyer.email ?? null },
        order: {
          userId,
          eventId,
          cpf,
          foreignDocument,
          paymentMethod: "free",
          amount: "0.00",
          status: "paid",
          registrationAnswers: registration.answers,
          placedAsGuest,
          leadTag: parseLeadTag(req.body?.leadTag),
        },
      });
      if (!created.ok && created.reason === "event_full") {
        return res
          .status(salesBlockedStatus("event_full"))
          .json({ message: salesBlockedMessage("event_full") });
      }
      if (!created.ok) {
        return res
          .status(409)
          .json({ message: "Você já possui inscrição confirmada para este evento." });
      }
      const order = created.order;

      let qrCodeData = "";
      let updatedOrder = order;
      if (!isOnlineEvent(event)) {
        qrCodeData = await qrCodeService.generateQRCode({
          orderId: order.id,
          eventId: event.id,
          userId,
        });
        updatedOrder = (await storage.updateOrder(order.id, { qrCodeData })) ?? order;
      }

      try {
        await sendPurchaseConfirmationEmail({
          to: buyer.email,
          userName: buyer.name,
          event,
          orderId: order.id,
          qrCodeData,
          qrCodeS3Url: updatedOrder?.qr_code_s3_url || "",
          confirmationKind: "free",
          myTicketsUrl: myTicketsUrlFor(order),
        });
      } catch (emailErr) {
        // The inscription itself succeeded; do not fail the request over e-mail.
        console.error("Erro ao enviar e-mail de inscrição gratuita:", emailErr);
      }

      const links = accessLinksForOrder({
        orderStatus: (updatedOrder ?? order).status,
        event,
      });

      return res.status(201).json({
        message: "Inscrição confirmada!",
        order: guestSafeOrder(withoutBuyerAnswers(updatedOrder ?? order), placedAsGuest),
        qrCode: qrCodeData || undefined,
        whatsappGroupUrl: links?.whatsappGroupUrl ?? null,
      });
    } catch (error) {
      console.error("POST /api/events/:id/subscribe:", error);
      return res.status(500).json({ message: "Erro ao confirmar inscrição" });
    }
  });

  app.get("/api/orders", authenticateToken, async (req: any, res) => {
    try {
      const userId = req.user.id;
      const page = parseInt(req.query.page as string) || 1;
      // console.log("🔍 GET /api/orders - Page:", page, "UserId:", userId);
      const limit = 10;

      // ADR-017: guest orders stay hidden until the account's e-mail is verified.
      const { orders, total } = await storage.getOrdersByUser(userId, page, limit, {
        includeGuestOrders: req.user.emailVerified === true,
      });

      res.json({
        orders: orders.map(withOrderAccessLinks),
        totalPages: Math.ceil(total / limit),
        currentPage: page,
      });
    
    } catch (error) {
      console.error("Get orders error:", error);
      res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  app.get("/api/orders/:id", authenticateToken, async (req: any, res) => {
    try {
      const { id } = req.params;

      const order = await storage.getOrder(id);
      if (!order || !ownerCanSeeOrder(order, req.user)) {
        return res.status(404).json({ message: "Pedido não encontrado" });
      }

      res.json(withoutBuyerAnswers(order));
    } catch (error) {
      console.error("Get order error:", error);
      res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  /**
   * Manually check payment status. Two callers: the logged-in owner (the "atualizar" button
   * in Meus Ingressos) and a guest polling with the X-Order-Access token their checkout
   * returned (ADR-017). The token path answers only the status, never the order row.
   */
  app.post("/api/orders/:id/check-status", authenticateTokenOrGuest, async (req: any, res) => {
    try {
      const { id } = req.params;

      const accessHeader = req.headers["x-order-access"];
      if (accessHeader !== undefined) {
        const tokenOrderId = typeof accessHeader === "string" ? orderIdFromAccessToken(accessHeader) : null;
        const order = tokenOrderId === id ? await storage.getOrder(id) : undefined;
        if (!order) {
          return res.status(404).json({ message: "Pedido não encontrado" });
        }
        const refreshed = await refreshOrderPayment(order);
        return res.json({ status: refreshed.order.status, paymentStatus: refreshed.paymentStatus ?? null });
      }

      if (!req.user) {
        return res.status(401).json({ message: "Token de acesso necessário" });
      }

      const order = await storage.getOrder(id);
      if (!order || !ownerCanSeeOrder(order, req.user)) {
        return res.status(404).json({ message: "Pedido não encontrado" });
      }

      const refreshed = await refreshOrderPayment(order);
      switch (refreshed.kind) {
        case "no_payment_id":
          return res.status(400).json({ message: "Pedido sem ID de pagamento" });
        case "confirmed":
          return res.json({
            message: "Pagamento confirmado!",
            order: withoutBuyerAnswers(refreshed.order),
          });
        case "duplicate_other_paid":
          return res.status(409).json({
            message:
              "Já existe ingresso confirmado para este evento. Este pagamento duplicado foi descartado; o estorno será processado quando possível.",
            order: withoutBuyerAnswers(refreshed.order),
          });
        case "already_paid":
          return res.json({
            message: "Pagamento já estava confirmado.",
            order: withoutBuyerAnswers(refreshed.order),
          });
        case "confirm_failed":
          return res.status(400).json({
            message: "Não foi possível confirmar o pagamento deste pedido.",
            order: withoutBuyerAnswers(refreshed.order),
          });
        case "cancelled":
          return res.json({
            message: "Pagamento cancelado",
            order: withoutBuyerAnswers(refreshed.order),
          });
        default:
          return res.json({
            message: refreshed.paymentStatus
              ? `Status do pagamento: ${refreshed.paymentStatus}`
              : `Status do pedido: ${refreshed.order.status}`,
            order: withoutBuyerAnswers(refreshed.order),
            paymentStatus: refreshed.paymentStatus,
          });
      }
    } catch (error) {
      console.error("Check payment status error:", error);
      res.status(500).json({ message: "Erro ao verificar status do pagamento" });
    }
  });

  // Cancel order
  app.delete("/api/orders/:id/cancel", authenticateToken, async (req: any, res) => {
    try {
        const { id } = req.params;
        const userId = req.user.id;

        const result = await executeOrderCancel(id, {
          actor: "user",
          userId,
          userEmailVerified: req.user.emailVerified === true,
        });

        if (!result.ok) {
          if (result.code === "not_found") {
            return res.status(404).json({ message: "Pedido não encontrado" });
          }
          if (result.code === "forbidden") {
            return res.status(403).json({ message: "Acesso não autorizado" });
          }
          if (result.code === "already_cancelled") {
            return res.status(409).json({ message: "Este ingresso já está cancelado." });
          }
          if (result.code === "invalid_status") {
            return res.status(400).json({ message: "Este pedido não pode ser cancelado" });
          }
          if (result.code === "asaas_unavailable") {
            return res.status(409).json({ message: ASAAS_CANCEL_UNAVAILABLE_MESSAGE });
          }
          return res.status(400).json({ message: "Não foi possível cancelar o pedido." });
        }

        res.status(200).json({ message: result.message });
    } catch (error) {
        console.error("Cancel order error:", error);
        res.status(500).json({ message: "Erro ao cancelar o pedido" });
    }
  });

  // Asaas webhook for payment notifications

  // Verify ticket endpoint - Admin only
  app.post("/api/verify-ticket", authenticateToken, async (req: any, res) => {
    try {
      const userId = req.user.id;
      const user = await storage.getUser(userId);
      
      // Check if user is admin
      if (!user?.isAdmin) {
        return res.status(403).json({ 
          success: false, 
          message: "Acesso negado. Apenas administradores podem verificar ingressos." 
        });
      }
      
      const { qrCodeData } = req.body;
      
      if (!qrCodeData) {
        return res.status(400).json({ 
          success: false, 
          message: "QR Code não fornecido" 
        });
      }

      // Verify QR code
      const verification = qrCodeService.verifyQRCode(qrCodeData);
      
      if (!verification.valid) {
        return res.status(400).json({ 
          success: false, 
          message: verification.error || "QR Code inválido" 
        });
      }

      // Get order from database
      const order = await storage.getOrder(verification.data.orderId);
      
      if (!order) {
        return res.status(404).json({ 
          success: false, 
          message: "Ingresso não encontrado" 
        });
      }

      if (order.status === "cancelled") {
        return res.status(400).json({
          success: false,
          message: "Ingresso Cancelado",
          error: "Ingresso Cancelado",
        });
      }

      // Check if ticket was already used more than it should
      if (order.amntUsed >= order.maxUses) {
        return res.status(400).json({ 
          success: false, 
          message: "Ingresso já foi utilizado o número máximo de vezes" 
        });
      }

      if (order.status !== "paid") {
        return res.status(400).json({
          success: false,
          message: "Pagamento não confirmado.",
          error: "Pagamento não confirmado.",
        });
      }

      // Mark ticket as used
      await storage.updateOrder(order.id, { 
        qrCodeUsed: true,
        qrCodeUsedAt: new Date(),
        amntUsed: order.amntUsed + 1
      });

      const displayName = await enqueueEventPrintIfEnabled(order);

      // Get event info for response
      const event = await storage.getEvent(order.eventId);

      res.json({ 
        success: true, 
        message: "Ingresso verificado com sucesso",
        userName: displayName,
        eventTitle: event?.title || "Evento"
      });
    } catch (error) {
      console.error("Ticket verification error:", error);
      res.status(500).json({ 
        success: false, 
        message: "Erro ao verificar ingresso" 
      });
    }
  });

  app.post("/api/webhooks/asaas", async (req, res) => {
    try {
      const asaasToken = req.headers['asaas-access-token'] as string | undefined;
      
      if (!asaasService.validateWebhookSignature(asaasToken)) {
        console.warn("Invalid or missing Asaas webhook token received.");
        return res.status(401).json({ error: "Unauthorized" });
      }
      
      const { event: eventType, payment } = req.body;
      
      console.log("Asaas webhook received and validated:", eventType, payment?.id);

      // creditCardToken is a reusable charge token: never logged (brand and last 4 may stay).
      console.log(
        "Full webhook payload:",
        JSON.stringify(req.body, (key, value) => (key === "creditCardToken" ? undefined : value), 2),
      );
      
      // Handle different payment events
      // Risk analysis approval counts as paid only when the payload already says so: the docs do not
      // say whether PAYMENT_CONFIRMED follows it.
      const paidStatus = payment?.status === "CONFIRMED" || payment?.status === "RECEIVED";
      if (
        eventType === "PAYMENT_CONFIRMED" ||
        eventType === "PAYMENT_RECEIVED" ||
        (eventType === "PAYMENT_APPROVED_BY_RISK_ANALYSIS" && paidStatus)
      ) {
        const order = await findOrderForPaidAsaasPayment(payment);

        if (order) {
          const result = await finalizeOrderPaidLikeWebhook(order, {
            billingType: payment?.billingType || "unknown",
            value: payment?.value ?? null,
            paymentId: payment?.id ?? null,
            installment: payment?.installment ?? null,
          });
          if (!result.ok && result.code === "duplicate_other_paid") {
            console.warn(`Duplicate paid inscription discarded for order ${order.id} (event ${order.eventId})`);
          }
          const pixOrBoleto = payment?.billingType === "PIX" || payment?.billingType === "BOLETO";
          if (!result.ok && result.code === "not_pending" && result.status === "cancelled") {
            if (pixOrBoleto) {
              // Paid after the order expired (PAYMENT_OVERDUE cancelled it): no ticket, money back.
              await refundAndNotify(order, payment, "late");
            } else if (payment?.id && !(await asaasService.isRefunded(payment.id).catch(() => false))) {
              // Card: installments of a discarded duplicate were refunded as a whole plan (and
              // read as refunded here). Anything else, e.g. CONFIRMED→RECEIVED of an order an
              // admin cancelled after it was paid, is a human decision, never an automatic refund.
              console.error(`REFUND_NEEDED order=${order.id} payment=${payment.id}: card payment on a cancelled order`);
            }
          }
          // A5 (PIX/boleto): a second charge paid for an order another charge already paid
          // (e.g. both a regenerated PIX and the old one). Card installments are never here.
          if (
            !result.ok &&
            result.code === "already_paid" &&
            pixOrBoleto &&
            payment?.id &&
            order.asaasPaymentId &&
            payment.id !== order.asaasPaymentId
          ) {
            await refundAndNotify(order, payment, "duplicate");
          }
        }
      } else if (
        (eventType === "PAYMENT_OVERDUE" ||
          eventType === "PAYMENT_DELETED" ||
          eventType === "PAYMENT_REPROVED_BY_RISK_ANALYSIS" ||
          eventType === "PAYMENT_CREDIT_CARD_CAPTURE_REFUSED") &&
        payment?.id
      ) {
        // Only the charge the order currently holds may cancel it: an older charge of the
        // same order, or one payment generated by a card link, never does. Reproval and refused
        // capture are card events; matching is by stored payment id only (inline pay_ ids), so a
        // legacy link order is not cancelled by one failed attempt on its link.
        let order = await storage.getOrderByAsaasPaymentId(payment.id);
        // Unknown outcome: the card answer was lost, so the order holds no payment id yet. The
        // externalReference then identifies it; an order with any stored id is never matched this way.
        if (!order && typeof payment.externalReference === "string") {
          const byReference = await storage.getOrder(payment.externalReference).catch(() => undefined);
          if (byReference && byReference.status === "pending" && !byReference.asaasPaymentId) {
            order = byReference;
          }
        }
        
        if (order && order.status === "pending") {
          await storage.cancelPendingOrder(order.id);
        }
      }

      res.status(200).json({ received: true });
    } catch (error) {
      console.error("Webhook error:", error);
      res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // Make user admin (development only - remove in production!)
  app.post("/api/make-admin/:userId", authenticateToken, async (req: any, res) => {
    try {
      // Only allow in development mode
      if (process.env.NODE_ENV === "production") {
        return res.status(403).json({ message: "Not available in production" });
      }

      const { userId } = req.params;
      
      // Update user to be admin
      await storage.updateUser(userId, { isAdmin: true });
      
      const user = await storage.getUser(userId);
      res.json({ 
        message: "User is now admin", 
        user: { 
          id: user?.id,
          name: user?.name,
          email: user?.email,
          isAdmin: user?.isAdmin 
        }
      });
    } catch (error) {
      console.error("Error making user admin:", error);
      res.status(500).json({ message: "Erro ao tornar usuário admin" });
    }
  });

  // User profile routes
  app.put("/api/profile", authenticateToken, async (req: any, res) => {
    try {
      const userId = req.user.id;
      const { currentPassword } = req.body ?? {};

      // SECURITY: allowlist, never a blacklist. See profileUpdateSchema for
      // the full rationale (this endpoint previously allowed any user to set
      // isAdmin=true and take over the admin surface).
      const parsedUpdates = profileUpdateSchema.safeParse(req.body ?? {});
      if (!parsedUpdates.success) {
        return res.status(400).json({
          message: parsedUpdates.error.errors[0]?.message ?? "Dados inválidos",
        });
      }

      const updates: Record<string, unknown> = { ...parsedUpdates.data };
      const normalizedCurrentEmail =
        typeof req.user.email === "string" ? req.user.email.trim().toLowerCase() : "";

      // Define sensitive fields that require password verification.
      // Casing-only email edits are the same mailbox and do not ask for the password.
      const sensitiveFields = PROFILE_SENSITIVE_FIELDS;
      const hasChangedSensitiveField = sensitiveFields.some((field) => {
        if (updates[field] === undefined) return false;
        if (field === "email") return updates.email !== normalizedCurrentEmail;
        return updates[field] !== req.user[field];
      });
      
      // Require password for sensitive field changes
      if (hasChangedSensitiveField) {
        if (!currentPassword) {
          return res.status(400).json({ 
            message: "Senha atual é necessária para alterar informações sensíveis" 
          });
        }
        
        // A guest row (ADR-017) has no password to confirm with.
        if (!hasPassword(req.user)) {
          return res.status(400).json(PASSWORD_NOT_SET_BODY);
        }

        // Verify password
        const isValidPassword = await bcrypt.compare(currentPassword, req.user.password);
        if (!isValidPassword) {
          return res.status(401).json({ message: "Senha incorreta" });
        }
      }

      // Convert birthDate string to Date object if present
      if (updates.birthDate && typeof updates.birthDate === 'string') {
        // Handle Brazilian date format (dd/mm/yyyy)
        const [day, month, year] = updates.birthDate.split('/').map(Number);
        if (day && month && year) {
          updates.birthDate = new Date(year, month - 1, day);
        } else {
          // Try ISO format as fallback
          updates.birthDate = new Date(updates.birthDate);
        }
      }

      if (
        typeof updates.email === "string" &&
        updates.email !== normalizedCurrentEmail
      ) {
        // A new address has not been proved yet; an unproved current one cannot be moved.
        if (req.user.emailVerified !== true) {
          return res.status(400).json({
            code: "email_not_verified",
            message: "Confirme seu e-mail atual antes de alterá-lo: use “Esqueci minha senha” para receber o link.",
          });
        }
        updates.emailVerified = false;
        const existing = await storage.getUserByEmail(updates.email);
        if (existing && existing.id !== userId) {
          return res.status(400).json({ message: "Email já cadastrado" });
        }
      }

      if (typeof updates.name === "string" && updates.name.trim()) {
        updates.name = toTitleCaseName(updates.name);
      }
      if (typeof updates.phone === "string" && updates.phone.trim()) {
        try {
          updates.phone = normalizePhoneE164(updates.phone, "BR");
        } catch {
          return res.status(400).json({ message: "Telefone inválido" });
        }
      }

      const updatedUser = await storage.updateUser(userId, updates);
      
      if (!updatedUser) {
        return res.status(404).json({ message: "Usuário não encontrado" });
      }

      res.json(toPublicUser(updatedUser));
    } catch (error) {
      console.error("Update profile error:", error);
      if (isUsersEmailUniqueViolation(error)) {
        return res.status(400).json({ message: "Email já cadastrado" });
      }
      res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  /**
   * ADR-016: CPF or passport, asked at the first in-person or paid
   * inscription, plus the address for in-person events. The document is
   * write-once (support changes it); PUT /api/profile keeps stripping it.
   */
  app.put("/api/profile/identity", authenticateToken, async (req: any, res) => {
    try {
      const parsed = profileIdentitySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return res.status(400).json({ message: parsed.error.errors[0]?.message ?? "Dados inválidos" });
      }
      const { isForeigner, cpf, foreignDocument, address } = parsed.data;
      const sendsDocument = isForeigner === true || cpf !== undefined || foreignDocument !== undefined;
      if (!sendsDocument && address === undefined) {
        return res.status(400).json({ message: "Informe o documento ou o endereço." });
      }

      let document: { isForeigner: boolean; cpf: string | null; foreignDocument: string | null } | undefined;
      if (sendsDocument) {
        const identity = resolveRegisterIdentity({ isForeigner, cpf, foreignDocument });
        if (!identity.ok) {
          return res.status(400).json({ message: identity.message });
        }
        document = {
          isForeigner: identity.isForeigner,
          cpf: identity.cpf,
          foreignDocument: identity.foreignDocument,
        };
      }

      const result = await storage.setUserIdentity(req.user.id, { document, address });
      if (!result.ok) {
        if (result.reason === "document_already_set") {
          return res.status(409).json({ message: "Documento já informado; fale com o suporte para alterar." });
        }
        if (result.reason === "document_taken") {
          return res.status(409).json({ message: "Este documento já está cadastrado em outra conta." });
        }
        return res.status(404).json({ message: "Usuário não encontrado" });
      }

      res.json(toPublicUser(result.user));
    } catch (error) {
      console.error("PUT /api/profile/identity:", error);
      res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  app.put("/api/profile/password", authenticateToken, async (req: any, res) => {
    try {
      const userId = req.user.id;
      const { currentPassword, newPassword } = req.body;

      if (typeof currentPassword !== "string" || typeof newPassword !== "string" || !currentPassword || !newPassword) {
        return res.status(400).json({ message: "Senhas são obrigatórias" });
      }

      if (newPassword.length < 6) {
        return res.status(400).json({ message: "Nova senha deve ter pelo menos 6 caracteres" });
      }

      if (!hasPassword(req.user)) {
        return res.status(400).json(PASSWORD_NOT_SET_BODY);
      }

      // Verify current password
      const isValidPassword = await bcrypt.compare(currentPassword, req.user.password);
      if (!isValidPassword) {
        return res.status(400).json({ message: "Senha atual incorreta" });
      }

      // Hash new password
      const hashedPassword = await bcrypt.hash(newPassword, 10);

      // Update password. The new hash ends every other session (pv claim), so
      // this one gets a fresh token.
      await storage.updateUser(userId, { password: hashedPassword });

      res.json({ message: "Senha alterada com sucesso", token: signSessionToken({ id: userId, password: hashedPassword }) });
    } catch (error) {
      console.error("Change password error:", error);
      res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // Delete account endpoint
  app.delete("/api/profile", authenticateToken, async (req: any, res) => {
    try {
      const userId = req.user.id;
      const { password } = req.body;

      // Require password confirmation for security
      if (!password) {
        return res.status(400).json({ message: "Senha é obrigatória para confirmar exclusão" });
      }

      if (!hasPassword(req.user)) {
        return res.status(400).json(PASSWORD_NOT_SET_BODY);
      }

      // Verify password
      const isValidPassword = await bcrypt.compare(password, req.user.password);
      if (!isValidPassword) {
        return res.status(401).json({ message: "Senha incorreta" });
      }

      // An account whose e-mail was never proved may sit on a stranger's guest orders (ADR-017):
      // keep the row and its orders, end every session by clearing the password, and answer
      // as for a real delete so nothing shows that orders exist.
      if (req.user.emailVerified !== true && (await storage.userHasGuestOrder(userId))) {
        await storage.updateUser(userId, { password: null });
        return res.json({ message: "Conta excluída com sucesso" });
      }

      // Delete user account and all related data
      const deleted = await storage.deleteUser(userId);
      
      if (deleted) {
        res.json({ message: "Conta excluída com sucesso" });
      } else {
        res.status(404).json({ message: "Usuário não encontrado" });
      }
    } catch (error) {
      console.error("Delete account error:", error);
      res.status(500).json({ message: "Erro interno do servidor" });
    }
  });

  // Courtesy Links Routes
  app.post("/api/courtesy-links", authenticateToken, async (req: any, res) => {
    try {
      // Check if user is admin
      if (!req.user.isAdmin) {
        return res.status(403).json({ message: "Acesso negado. Apenas administradores podem criar links de cortesia." });
      }

      const { eventId, ticketCount, overridePrice } = req.body;

      if (!eventId || !ticketCount || ticketCount < 1) {
        return res.status(400).json({ message: "Dados inválidos. Forneça eventId e ticketCount." });
      }

      // Check if event exists
      const event = await storage.getEvent(eventId);
      if (!event) {
        return res.status(404).json({ message: "Evento não encontrado" });
      }

      if (await courtesyCapBlocksActivation(eventId)) {
        return res.status(400).json({ message: COURTESY_LIMIT_REACHED });
      }

      // Generate unique code
      const code = `CDPI${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).substring(2, 7).toUpperCase()}`;

      // Create courtesy link
      const link = await storage.createCourtesyLink({
        code,
        eventId,
        ticketCount: parseInt(ticketCount),
        createdBy: req.user.id,
        isActive: true,
        overridePrice: overridePrice || null,
      });

      const finalUrl = courtesyEntryUrl(
        `${req.protocol}://${req.get("host")}`,
        link.eventId,
        link.code,
        link.overridePrice,
      );

      res.status(201).json({
        ...link,
        redeemUrl: finalUrl
      });
    } catch (error) {
      console.error("Create courtesy link error:", error);
      res.status(500).json({ message: "Erro ao criar link de cortesia" });
    }
  });

  app.get("/api/courtesy-links", authenticateToken, async (req: any, res) => {
  try {
    // console.log("🔍 GET /api/courtesy-links - UserId:", req.user.id, "Page:", req.query.page);
    
    if (!req.user.isAdmin) {
      return res.status(403).json({ message: "Acesso negado" });
    }
    const userId = req.user.id;
    const page = parseInt(req.query.page as string) || 1;
    const limit = 10;
    const { links, total } = await storage.getCourtesyLinksByCreator(userId, page, limit);

    // Add event details to each link
      const linksWithDetails = await Promise.all(links.map(async (link) => {
        const event = await storage.getEvent(link.eventId);
        
        const finalUrl = courtesyEntryUrl(
          `${req.protocol}://${req.get("host")}`,
          link.eventId,
          link.code,
          link.overridePrice,
        );
        
        return {
          ...link,
          event,
          redeemUrl: finalUrl,
          remainingTickets: link.ticketCount - (link.usedCount || 0)
        };
      }));
    
    // console.log("📦 Found links:", linksWithDetails.length, "Total:", total); 
    
    res.json({
      links: linksWithDetails,
      totalPages: Math.ceil(total / limit),
      currentPage: page,
    });
  } catch (error) {
    console.error("Get courtesy links error:", error);
    res.status(500).json({ message: "Erro ao buscar links de cortesia" });
  }
});

  app.get("/api/courtesy-links/:code", async (req, res) => {
    try {
      const { code } = req.params;
      
      const link = await storage.getCourtesyLinkByCode(code);
      if (!link) {
        return res.status(404).json({ message: "Link de cortesia não encontrado" });
      }

      if (!link.isActive) {
        return res.status(400).json({ message: "Link de cortesia inativo" });
      }

      const remainingTickets = link.ticketCount - (link.usedCount || 0);
      if (remainingTickets <= 0) {
        return res.status(400).json({ message: "Todos os ingressos deste link já foram resgatados" });
      }

      const event = await storage.getEvent(link.eventId);

      // Public: the meeting link and password are only sent after redemption.
      res.json({
        ...link,
        event: event ? toPublicEvent(event) : event,
        remainingTickets
      });
    } catch (error) {
      console.error("Get courtesy link error:", error);
      res.status(500).json({ message: "Erro ao buscar link de cortesia" });
    }
  });

  app.post("/api/courtesy/redeem", authenticateToken, async (req: any, res) => {
    try {
      const userId = req.user.id;
      // leadTag must never reach userData (it is not a user field).
      const { code, leadTag: rawLeadTag, ...userData } = req.body ?? {};
      const leadTag = parseLeadTag(rawLeadTag);

      // Get courtesy link
      const link = await storage.getCourtesyLinkByCode(code);
      if (!link) {
        return res.status(404).json({ message: "Link de cortesia não encontrado" });
      }

      if (link.overridePrice) {
      return res.status(400).json({ message: "Este é um código de desconto e deve ser usado na página do evento, não no resgate de cortesia." });
      }

      if (!link.isActive) {
        return res.status(400).json({ message: "Link de cortesia inativo" });
      }

      // Check if there are remaining tickets
      const remainingTickets = link.ticketCount - (link.usedCount || 0);
      if (remainingTickets <= 0) {
        return res.status(400).json({ message: "Todos os ingressos deste link já foram resgatados" });
      }

      // Get event details
      const event = await storage.getEvent(link.eventId);
      if (!event) {
        return res.status(404).json({ message: "Evento não encontrado" });
      }

      // Online courtesy asks no document, birth date or address (ADR-016).
      const online = isOnlineEvent(event);
      const validationResult = (online ? onlineCourtesyRedemptionSchema : courtesyRedemptionSchema).safeParse(userData);
      if (!validationResult.success) {
        return res.status(400).json({ 
          message: "Dados inválidos", 
          errors: validationResult.error.errors 
        });
      }

      // The attendee may not be the redeeming account: the legacy questions
      // come from the attendee's own form fields, never from req.user's profile.
      const registration = resolveRegistrationAnswers({
        fields: event.registrationForm,
        body: withLegacyProfileAnswers(event.registrationForm, req.body ?? {}, {
          occupation: userData.occupation,
          partnerCompany: userData.partnerCompany,
        }),
      });
      if (!registration.ok) {
        return registrationAnswersFailure(res, req.body, registration.message);
      }

      const isForeigner = !online && userData.isForeigner === true;
      const foreignDocument = isForeigner
        ? normalizeForeignDocument(userData.foreignDocument ?? "")
        : null;
      const attendeeCpf: string | null = online || isForeigner ? null : (userData.cpf ?? null);
      if (isForeigner && !foreignDocument) {
        return res.status(400).json({ message: "Documento estrangeiro inválido" });
      }
      if (!online && !isForeigner && !attendeeCpf) {
        return res.status(400).json({ message: "CPF inválido" });
      }

      // Update user information with courtesy data
      const birthDateObj = online ? null : new Date(userData.birthDate);

      let phoneNorm: string;
      let nameNorm: string;
      try {
        phoneNorm = normalizePhoneE164(userData.phone, "BR");
        nameNorm = toTitleCaseName(userData.name);
      } catch {
        return res.status(400).json({ message: "Telefone inválido" });
      }

      // The duplicate and capacity checks run inside the claim, on the locked event row.
      //
      // NOTE: `salesClosed` ("Encerrar Vendas") is deliberately NOT checked here.
      // Closing sales blocks new purchases and free subscriptions only; courtesy
      // redemption must keep working so invited guests can still claim a seat.
      // Use `isActive` if the whole event needs to be shut down.
      const claim = await storage.claimCourtesyRedeem({
        eventId: link.eventId,
        linkId: link.id,
        userId,
        // By the attendee, never the redeeming account (one account may redeem
        // for several attendees): in-person by document, as before; online has
        // no document, so by the attendee's e-mail.
        holder: { cpf: attendeeCpf, foreignDocument, email: online ? userData.email : null },
        registrationAnswers: registration.answers,
        leadTag,
        attendee: {
          name: nameNorm,
          email: userData.email,
          cpf: attendeeCpf,
          isForeigner,
          foreignDocument,
          phone: phoneNorm,
          birthDate: birthDateObj,
          address: online ? null : userData.address,
          partnerCompany: userData.partnerCompany,
          occupation: userData.occupation,
          eventTitle: event.title,
        },
      });
      if (!claim.ok) {
        const message =
          claim.reason === "already_registered"
            ? isForeigner
              ? "Documento já cadastrado para este evento"
              : attendeeCpf
                ? "CPF já cadastrado para este evento"
                : "E-mail já inscrito neste evento."
            : claim.reason === "event_full"
              ? "Evento lotado"
              : COURTESY_LIMIT_REACHED;
        return res.status(400).json({ message });
      }
      const newAttendee = claim.attendee;
      const order = claim.order;

      let qrCodeData = "";
      let updatedOrder = order;
      if (!isOnlineEvent(event)) {
        qrCodeData = await qrCodeService.generateQRCode({
          orderId: order.id,
          eventId: event.id,
          userId: userId,
        });
        updatedOrder = (await storage.updateOrder(order.id, {
          qrCodeData,
        })) ?? order;
      }

      let qrCodeS3Url = "";
      if (!isOnlineEvent(event)) {
        // Wait for S3 URL to be available with retry logic
        let finalOrderDetails = null;
        let retries = 0;
        const maxRetries = 100;

        while (retries < maxRetries) {
          finalOrderDetails = await storage.getOrder(order.id);

          if (finalOrderDetails?.qr_code_s3_url) {
            break;
          }

          await new Promise(resolve => setTimeout(resolve, 200 * Math.pow(1.5, retries)));
          retries++;
        }

        if (!finalOrderDetails) {
          console.error("Could not retrieve final order details for courtesy redemption:", order.id);
          return res.status(201).json({
            message: "Cortesia resgatada com sucesso! Ocorreu um erro ao enviar o email do ingresso.",
            order: withoutBuyerAnswers(order),
            qrCode: qrCodeData
          });
        }
        qrCodeS3Url = finalOrderDetails.qr_code_s3_url || "";
      }

      try {
        await sendPurchaseConfirmationEmail({
          to: userData.email,
          userName: newAttendee.name,
          event,
          orderId: order.id,
          qrCodeData,
          qrCodeS3Url,
          confirmationKind: "courtesy",
        });
      } catch (emailErr) {
        console.error("Erro ao enviar e-mail de cortesia:", emailErr);
      }

      res.status(201).json({
        message: "Cortesia resgatada com sucesso!",
        order: withoutBuyerAnswers(updatedOrder),
        qrCode: qrCodeData || undefined,
      });
    } catch (error) {
      console.error("Redeem courtesy error:", error);
      res.status(500).json({ message: "Erro ao resgatar cortesia" });
    }
  });

  function detectDelimiter(csvBuffer: Buffer): string {
  const sample = decodeCsvBuffer(csvBuffer).split('\n')[0]; // Get first line
  
  const commaCount = (sample.match(/,/g) || []).length;
  const semicolonCount = (sample.match(/;/g) || []).length;
  const tabCount = (sample.match(/\t/g) || []).length;
  
  // Return the delimiter with the highest count
  if (semicolonCount > commaCount && semicolonCount > tabCount) {
    return ';';
  } else if (tabCount > commaCount && tabCount > semicolonCount) {
    return '\t';
  }
  
  return ','; // Default to comma
}

  app.post(
    "/api/admin/events/:eventId/courtesy/mass-send",
    authenticateToken,
    upload.fields([
      { name: "csvFile", maxCount: 1 },
      { name: "attachment", maxCount: 1 },
    ]),
    async (req: any, res) => {
      if (!req.user.isAdmin) {
        return res.status(403).json({ message: "Acesso negado." });
      }
      const eventParsed = z.string().uuid().safeParse(req.params.eventId);
      if (!eventParsed.success) {
        return res.status(400).json({ message: "eventId inválido." });
      }
      const routeEventId = eventParsed.data;
      const eventMs = await storage.getEvent(routeEventId);
      if (!eventMs) {
        return res.status(404).json({ message: "Evento não encontrado." });
      }
      if (!req.files?.csvFile) {
        return res.status(400).json({ message: "Nenhum arquivo CSV enviado." });
      }

      try {
        const csvBuffer = req.files.csvFile[0].buffer;
        const attachmentFile = req.files?.attachment ? req.files.attachment[0] : null;

        // 1. Prepare attachment data to be stored
        const attachmentData = attachmentFile
          ? {
              filename: attachmentFile.originalname,
              content: attachmentFile.buffer.toString("base64"),
              type: attachmentFile.mimetype,
            }
          : null;

        // 2. Add the job to the database queue
        await storage.addMassSendJobToQueue({
          csvData: decodeCsvBuffer(csvBuffer),
          attachmentData: attachmentData ? JSON.stringify(attachmentData) : null,
          createdBy: req.user.id,
        });

        // 3. Respond IMMEDIATELY
        console.log("Mass send job has been queued.");
        res.status(202).json({
          message:
            "Processamento do CSV iniciado. Os e-mails serão enviados em segundo plano.",
        });
      } catch (error) {
        console.error("Error queuing CSV job:", error);
        res.status(500).json({ message: "Erro ao enfileirar o processamento." });
      }
    },
  );

  /** Same as `/api/admin/events/:eventId/courtesy/mass-send` — CSV rows supply `event_id`; URL event is unused by the worker. */
  app.post(
    "/api/admin/courtesy/mass-send",
    authenticateToken,
    upload.fields([
      { name: "csvFile", maxCount: 1 },
      { name: "attachment", maxCount: 1 },
    ]),
    async (req: any, res) => {
      if (!req.user.isAdmin) {
        return res.status(403).json({ message: "Acesso negado." });
      }
      if (!req.files?.csvFile) {
        return res.status(400).json({ message: "Nenhum arquivo CSV enviado." });
      }

      try {
        const csvBuffer = req.files.csvFile[0].buffer;
        const attachmentFile = req.files?.attachment ? req.files.attachment[0] : null;

        const attachmentData = attachmentFile
          ? {
              filename: attachmentFile.originalname,
              content: attachmentFile.buffer.toString("base64"),
              type: attachmentFile.mimetype,
            }
          : null;

        await storage.addMassSendJobToQueue({
          csvData: decodeCsvBuffer(csvBuffer),
          attachmentData: attachmentData ? JSON.stringify(attachmentData) : null,
          createdBy: req.user.id,
        });

        console.log("Mass send job has been queued.");
        res.status(202).json({
          message:
            "Processamento do CSV iniciado. Os e-mails serão enviados em segundo plano.",
        });
      } catch (error) {
        console.error("Error queuing CSV job:", error);
        res.status(500).json({ message: "Erro ao enfileirar o processamento." });
      }
    },
  );

  /**
   * Certificates: PDF generation is delegated to AWS Lambda (`AWS_LAMBDA_ARN`, synchronous Invoke).
   * The IAM principal running this server needs `lambda:InvokeFunction` on that ARN.
   * Payload fields: templateS3Url, nomeCompleto, userId, eventId, outputBucket (`AWS_S3_BUCKET_NAME`).
   */
  const certificateTemplateReady = and(
    isNotNull(events.certificateTemplateUrl),
    sql`trim(${events.certificateTemplateUrl}) <> ''`,
  );

  /**
   * Single source of the certificate eligibility join (list count, list rows and generate).
   * Every event opens at 21:30 America/Sao_Paulo on its day (`events.date < releaseCutoff`,
   * see `certificateReleaseCutoff`). Then: presencial needs a checked-in order (`qr_code_used`);
   * online orders never get a QR code, so an online event qualifies on a paid order (paid, free
   * and courtesy are all 'paid'). A NULL modality can never equal 'online', so it counts as
   * not online.
   */
  const certificateEligibleOrderOn = (
    userId: string,
    visibleGuestOrders: SQL,
    releaseCutoff: Date,
  ) =>
    and(
      eq(orders.eventId, events.id),
      eq(orders.userId, userId),
      visibleGuestOrders,
      lt(events.date, releaseCutoff),
      or(
        eq(orders.qrCodeUsed, true),
        and(eq(events.modality, "online"), eq(orders.status, "paid")),
      ),
    );

  // ADR-017: an attended order placed as a guest counts toward certificates only once the
  // account's e-mail is verified (same rule as ownerCanSeeOrder, in SQL).
  const visibleGuestOrdersFor = (user: { emailVerified: boolean | null }) =>
    user.emailVerified === true ? sql`true` : eq(orders.placedAsGuest, false);

  app.get("/api/users/me/certificates", authenticateToken, async (req: any, res) => {
    try {
      const pageSize = 15;
      const page = Math.max(1, parseInt(String(req.query.page ?? "1"), 10) || 1);
      const offset = (page - 1) * pageSize;
      const userId = req.user.id as string;
      const visibleGuestOrders = visibleGuestOrdersFor(req.user);
      const releaseCutoff = certificateReleaseCutoff(new Date());

      const [{ c: total }] = await db
        .select({
          c: sql<number>`count(distinct ${events.id})::int`,
        })
        .from(events)
        .innerJoin(
          orders,
          certificateEligibleOrderOn(userId, visibleGuestOrders, releaseCutoff),
        )
        .where(certificateTemplateReady);

      const rows = await db
        .select({
          eventId: events.id,
          eventName: events.title,
          eventDate: events.date,
          npsType: events.npsType,
          certificateUrl: sql<string | null>`max(${certificates.certificateUrl})`,
        })
        .from(events)
        .innerJoin(
          orders,
          certificateEligibleOrderOn(userId, visibleGuestOrders, releaseCutoff),
        )
        .leftJoin(
          certificates,
          and(eq(certificates.eventId, events.id), eq(certificates.userId, userId)),
        )
        .where(certificateTemplateReady)
        .groupBy(events.id, events.title, events.date, events.npsType)
        .orderBy(desc(events.date))
        .limit(pageSize)
        .offset(offset);

      const totalPages = total > 0 ? Math.ceil(total / pageSize) : 0;

      // Certificate PDFs contain the attendee's name and live in a bucket that
      // is no longer world-readable. Sign each URL for this response; the
      // client always refetches from this endpoint, so a short TTL is fine.
      const data = await Promise.all(
        rows.map(async (row) => ({
          eventId: row.eventId,
          eventName: row.eventName,
          eventDate:
            row.eventDate instanceof Date
              ? row.eventDate.toISOString()
              : new Date(row.eventDate as string).toISOString(),
          npsType: row.npsType ?? "cdpi_event",
          certificateUrl: await toPresignedUrl(row.certificateUrl),
        })),
      );

      res.json({
        data,
        pagination: {
          page,
          pageSize,
          total,
          totalPages,
        },
      });
    } catch (error) {
      console.error("GET /api/users/me/certificates:", error);
      res.status(500).json({ message: "Erro ao listar certificados" });
    }
  });

  app.post("/api/certificates/generate", authenticateToken, async (req: any, res) => {
    const userId = req.user.id as string;
    const visibleGuestOrders = visibleGuestOrdersFor(req.user);

    const parsed = generateCertificateBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        message: "Dados inválidos",
        issues: parsed.error.flatten(),
      });
    }

    const { eventId, npsType, answers } = parsed.data;

    try {
      const [existing] = await db
        .select({ id: certificates.id })
        .from(certificates)
        .where(and(eq(certificates.userId, userId), eq(certificates.eventId, eventId)))
        .limit(1);
      if (existing) {
        return res.status(409).json({ error: "Certificate already generated" });
      }

      const [eventRow] = await db.select().from(events).where(eq(events.id, eventId)).limit(1);
      if (!eventRow) {
        return res.status(400).json({ message: "Evento não encontrado" });
      }

      if (eventRow.npsType !== npsType) {
        return res.status(409).json({
          message: "Tipo de NPS do evento não corresponde ao formulário enviado",
        });
      }

      const templateUrl = eventRow.certificateTemplateUrl?.trim();
      if (!templateUrl) {
        return res.status(400).json({ message: "Evento sem template de certificado" });
      }

      const releaseCutoff = certificateReleaseCutoff(new Date());
      const [eligible] = await db
        .select({ id: events.id })
        .from(events)
        .innerJoin(
          orders,
          certificateEligibleOrderOn(userId, visibleGuestOrders, releaseCutoff),
        )
        .where(and(eq(events.id, eventId), certificateTemplateReady))
        .limit(1);

      if (!eligible) {
        return res.status(400).json({ message: "Você não está elegível para certificado neste evento" });
      }

      const outputBucket = process.env.AWS_S3_BUCKET_NAME?.trim();
      if (!outputBucket) {
        console.error("POST /api/certificates/generate: AWS_S3_BUCKET_NAME is missing");
        return res.status(500).json({ message: "Configuração de armazenamento ausente" });
      }

      // normalizePhoneE164 throws on an invalid phone; surface it as 400, not 500.
      // Verified live 2026-09-04: "+5500000000002" used to yield a bare 500.
      let payload: ReturnType<typeof buildNpsInsertPayload>;
      try {
        payload = buildNpsInsertPayload(userId, eventId, npsType, answers);
      } catch (normErr: unknown) {
        const msg = normErr instanceof Error ? normErr.message : "Dados inválidos";
        return res.status(400).json({ message: msg });
      }
      const displayName = payload.row.name;

      let certificateUrl: string;
      try {
        certificateUrl = await invokeGenerateCertificatePdf({
          templateS3Url: templateUrl,
          nomeCompleto: displayName,
          userId,
          eventId,
          outputBucket,
        });
      } catch (lambdaErr: unknown) {
        console.error("Certificate Lambda:", lambdaErr);
        const mapped = certificateLambdaErrorResponse(lambdaErr);
        return res.status(mapped.status).json(mapped.body);
      }

      try {
        await db.transaction(async (tx) => {
          if (payload.table === "cdpi_event") {
            const r = payload.row;
            await tx.insert(npsCdpiEventResponses).values({
              userId: r.userId,
              eventId: r.eventId,
              name: r.name,
              email: r.email,
              phone: r.phone,
              workshopFeeling: r.workshopFeeling,
              themesRelevant: r.themesRelevant,
              instructorsDidactics: r.instructorsDidactics,
              highlight: r.highlight,
              careerValue: r.careerValue,
              wouldAttendAgain: r.wouldAttendAgain,
              supportRating: r.supportRating,
              supportOtherText: r.supportOtherText,
              messageToTeam: r.messageToTeam,
              privacyConsent: r.privacyConsent,
            });
          } else {
            const r = payload.row;
            await tx.insert(npsCdpiApoiandoResponses).values({
              userId: r.userId,
              eventId: r.eventId,
              name: r.name,
              email: r.email,
              phone: r.phone,
              overallScore: r.overallScore,
              futureTopics: r.futureTopics,
              organizationExperience: r.organizationExperience,
              organizationOtherText: r.organizationOtherText,
              feedback: r.feedback,
              privacyConsent: r.privacyConsent,
            });
          }

          await tx
            .update(users)
            .set({
              name: payload.row.name,
              phone: payload.row.phone,
              updatedAt: new Date(),
            })
            .where(eq(users.id, userId));

          await tx.insert(certificates).values({
            userId,
            eventId,
            certificateUrl,
            fullName: displayName,
          });
        });
      } catch (dbErr: unknown) {
        console.error("POST /api/certificates/generate DB after Lambda:", dbErr);
        return res.status(500).json({
          message:
            "Certificado gerado mas falhou ao salvar respostas. Entre em contato com o suporte.",
        });
      }

      // Sign before returning: the raw S3 URL is not publicly readable.
      return res.status(201).json({
        certificateUrl: (await toPresignedUrl(certificateUrl)) ?? certificateUrl,
      });
    } catch (error: any) {
      const code = error?.code ?? error?.cause?.code;
      if (code === "23505") {
        return res.status(409).json({ error: "Certificate already generated" });
      }
      console.error("POST /api/certificates/generate:", error);
      return res.status(500).json({ message: "Erro ao gerar certificado" });
    }
  });

  /**
   * Admin-only preview of the certificate PDF for any event (typically an upcoming one), rendered
   * with the admin's own account name. Writes NOTHING to the database. The Lambda's output key is
   * per user+event, so a preview would overwrite a real certificate: refused with 409 when the
   * admin already holds one for the event.
   */
  const previewCertificateBodySchema = z.object({ eventId: z.string().uuid() });
  app.post("/api/admin/certificates/preview", authenticateToken, async (req: any, res) => {
    if (!req.user.isAdmin) {
      return res.status(403).json({ message: "Acesso negado. Apenas administradores." });
    }
    const parsed = previewCertificateBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ message: "Dados inválidos", issues: parsed.error.flatten() });
    }
    const { eventId } = parsed.data;
    const userId = req.user.id as string;

    try {
      const [eventRow] = await db.select().from(events).where(eq(events.id, eventId)).limit(1);
      if (!eventRow) {
        return res.status(404).json({ message: "Evento não encontrado" });
      }
      const templateUrl = eventRow.certificateTemplateUrl?.trim();
      if (!templateUrl) {
        return res.status(400).json({ message: "Evento sem template de certificado" });
      }
      const outputBucket = process.env.AWS_S3_BUCKET_NAME?.trim();
      if (!outputBucket) {
        console.error("POST /api/admin/certificates/preview: AWS_S3_BUCKET_NAME is missing");
        return res.status(500).json({ message: "Configuração de armazenamento ausente" });
      }

      const [existing] = await db
        .select({ id: certificates.id })
        .from(certificates)
        .where(and(eq(certificates.userId, userId), eq(certificates.eventId, eventId)))
        .limit(1);
      if (existing) {
        return res.status(409).json({
          message:
            "Você já tem um certificado emitido para este evento. A prévia sobrescreveria o PDF real, então foi bloqueada.",
        });
      }

      const nomeCompleto = (req.user.name as string | null | undefined)?.trim();
      if (!nomeCompleto) {
        return res.status(400).json({
          message: "Preencha seu nome no perfil para gerar a prévia do certificado.",
        });
      }

      let certificateUrl: string;
      try {
        certificateUrl = await invokeGenerateCertificatePdf({
          templateS3Url: templateUrl,
          nomeCompleto,
          userId,
          eventId,
          outputBucket,
        });
      } catch (lambdaErr: unknown) {
        console.error("Certificate preview Lambda:", lambdaErr);
        const mapped = certificateLambdaErrorResponse(lambdaErr);
        return res.status(mapped.status).json(mapped.body);
      }

      // Never fall back to the raw URL: the S3 object is private.
      const signedUrl = await toPresignedUrl(certificateUrl);
      if (!signedUrl) {
        return res.status(502).json({ message: "Falha ao assinar o link do certificado" });
      }
      return res.status(200).json({ certificateUrl: signedUrl });
    } catch (error) {
      console.error("POST /api/admin/certificates/preview:", error);
      return res.status(500).json({ message: "Erro ao gerar prévia do certificado" });
    }
  });

  const httpServer = createServer(app);
  const { initPrintWebSocket } = await import("./print/printCoordinator");
  initPrintWebSocket(httpServer);
  return httpServer;
}
