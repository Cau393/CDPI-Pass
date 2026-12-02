import {
  users,
  events,
  orders,
  certificates,
  emailQueue,
  courtesyLinks,
  courtesyAttendees,
  massSendJobs,
  reminderTemplates,
  reminderJobs,
  communicateTemplates,
  communicateJobs,
  eventPrintSettings,
  printJobs,
  type User,
  type InsertUser,
  type Event,
  type InsertEvent,
  type Order,
  type InsertOrder,
  type EmailQueue,
  type InsertEmailQueue,
  type CourtesyLink,
  type InsertCourtesyLink,
  type CourtesyAttendee,
  type InsertCourtesyAttendee,
  type PrintJob,
  type CommunicateRecipientMode,
} from "@shared/schema";
import { db } from "./db";
import { isUsersEmailUniqueViolation } from "./utils/usersEmailUnique";
import { isEventFull } from "./utils/eventSalesPolicy";
import { eq, ne, desc, sql, asc, count, and, isNull, or, inArray, gte } from "drizzle-orm";
import type { RegistrationAnswer } from "@shared/eventRegistrationForm";
import type { LeadTag } from "@shared/leadTag";
import { s3Service } from "./services/s3Service";
import { buildUndoCheckInPatch } from "./utils/undoCheckInUpdate";
import { validateCourtesyTicketCountUpdate } from "./utils/courtesyTicketCountUpdate";
import { isCourtesyLimitReached } from "./utils/courtesyRedeemLimit";
import { MAX_PRINT_ATTEMPTS, nextStateAfterPrintFailure } from "./utils/printJobPolicy";
import {
  filterEligibleReminderLinks,
  deduplicateReminderLinksByEmail,
} from "./utils/reminderEligibility";

export type CancelOrderResult =
  | { ok: true; order: Order }
  | { ok: false; code: "not_found" }
  | { ok: false; code: "already_cancelled"; order: Order }
  | { ok: false; code: "invalid_status"; status: string };

/**
 * refund_then_discard: the payment of a duplicate is refunded and its pending order cancelled.
 * reject_only: report the duplicate and change nothing (admin "mark paid externally").
 */
export type DuplicatePaidPolicy = "refund_then_discard" | "reject_only";

export type CourtesyRedeemRejection = "limit_reached" | "already_registered" | "event_full";

export type ClaimPaidOrderResult =
  | { outcome: "paid"; order: Order }
  /** `order` is the row as it was before the discard (its QR S3 url is still there). */
  | { outcome: "duplicate_discarded"; order: Order }
  | { outcome: "duplicate_rejected" }
  | { outcome: "already_paid" }
  /** `status` is the order's status when known (null: missing, or changed while claiming). */
  | { outcome: "not_pending"; status: string | null };

export interface IStorage {
  // User operations
  getUser(id: string): Promise<User | undefined>;
  getUserByEmail(email: string): Promise<User | undefined>;
  getUserByCpf(cpf: string): Promise<User | undefined>;
  getUserByForeignDocument(foreignDocument: string): Promise<User | undefined>;
  createUser(user: InsertUser): Promise<User>;
  /** ADR-017 guest buyer: a row with a NULL password; on an e-mail race returns the winner with created=false (the caller must re-check it). */
  createGuestUser(data: {
    email: string;
    name: string;
    phone: string;
    document: { isForeigner: boolean; cpf: string | null; foreignDocument: string | null } | null;
    address: string | null;
  }): Promise<{ user: User; created: boolean }>;
  updateUser(id: string, updates: Partial<User>): Promise<User | undefined>;
  verifyUserEmail(id: string): Promise<boolean>;
  deleteUser(id: string): Promise<boolean>;

  // Event operations
  getEvents(): Promise<Event[]>;
  /** All events (active and inactive), for admin tooling. */
  getAllEventsForAdmin(): Promise<Event[]>;
  /** Paginated list for admin (newest by date first). */
  getAllEventsForAdminPaginated(
    page: number,
    limit: number,
  ): Promise<{ events: Event[]; total: number }>;
  getEvent(id: string): Promise<Event | undefined>;
  createEvent(event: InsertEvent): Promise<Event>;
  /**
   * `touchUpdatedAt: false` for counter-only changes (attendee count): a sale
   * is not an edit and must not invalidate the `updatedAt` an admin loaded.
   * `expectedUpdatedAt` makes the write conditional (admin edits): undefined
   * is returned when the row changed since, or is gone.
   */
  updateEvent(
    id: string,
    updates: Partial<Event>,
    opts?: { touchUpdatedAt?: boolean; expectedUpdatedAt?: Date },
  ): Promise<Event | undefined>;
  /** Deletes event and dependent orders, courtesy links, and certificates. */
  deleteEvent(id: string): Promise<boolean>;

  // Order operations
  getOrder(id: string): Promise<Order | undefined>;
  /** "Meus ingressos": buyer-facing, so registration answers are not selected (ADR-016). */
  getOrdersByUser(
    userId: string,
    page: number,
    limit: number,
    options?: { includeGuestOrders?: boolean },
  ): Promise<{ orders: Omit<Order, "interestArea" | "registrationAnswers" | "leadTag">[]; total: number }>;
  /** Pending orders a user opened for an event since `since` (guest checkout cap, ADR-017; guest and session orders are counted apart). */
  countPendingOrdersSince(params: { userId: string; eventId: string; since: Date; placedAsGuest: boolean }): Promise<number>;
  /** True when the user owns at least one order placed through guest checkout (ADR-017). */
  userHasGuestOrder(userId: string): Promise<boolean>;
  createOrder(order: InsertOrder): Promise<Order>;
  updateOrder(id: string, updates: Partial<Order>): Promise<Order | undefined>;
  /** pending -> paid in one statement; false when the order was no longer pending. */
  /**
   * Turns a pending order into a paid one in one transaction (event row locked):
   * duplicate check, conditional pending→paid or pending→cancelled, seat and courtesy
   * usage. A throw rolls everything back, so the webhook can answer 500 and be retried.
   */
  claimPaidOrder(
    orderId: string,
    duplicatePolicy: DuplicatePaidPolicy,
    /** Asaas payment that paid it: stored in the same write when the order has no payment id yet, never replacing one. */
    paymentId?: string | null,
  ): Promise<ClaimPaidOrderResult>;
  /** Expired charge: pending→cancelled only, so a paid order is never cancelled from a stale read. */
  cancelPendingOrder(orderId: string): Promise<boolean>;
  getOrderByAsaasPaymentId(paymentId: string): Promise<Order | undefined>;
  /**
   * True when the event already has a paid order for this holder: the
   * account's own inscription (`userId`; courtesies it redeemed for other
   * people do not count), the document, or the e-mail (a courtesy attendee
   * with it, or the own inscription of the account with it).
   */
  isAlreadyRegisteredForEvent(params: {
    eventId: string;
    userId: string | null;
    cpf: string | null;
    foreignDocument: string | null;
    email: string | null;
  }): Promise<boolean>;
  /**
   * Free inscription: the already-registered check and the paid zero-value
   * order are written under one lock on the event row, so concurrent requests
   * of the same holder create one order. Also counts the attendee.
   */
  createFreeSubscription(params: {
    holder: { userId: string; cpf: string | null; foreignDocument: string | null; email: string | null };
    order: InsertOrder;
  }): Promise<{ ok: true; order: Order } | { ok: false; reason: "already_registered" | "event_full" }>;
  /** Atomic `current_attendees + 1`; not an edit, so `updated_at` stays. */
  incrementEventAttendees(eventId: string, executor?: Pick<typeof db, "update">): Promise<void>;
  /**
   * ADR-016 write-once document (+ editable address). A different document
   * than the one on file is `document_already_set`; a document owned by
   * another account is `document_taken`.
   */
  setUserIdentity(
    userId: string,
    identity: {
      document?: { isForeigner: boolean; cpf: string | null; foreignDocument: string | null };
      address?: string;
    },
    options?: { guestOnly?: boolean },
  ): Promise<
    | { ok: true; user: User }
    | { ok: false; reason: "document_already_set" | "document_taken" | "not_found" | "not_a_guest" }
  >;
  /** True when another order (not excludeOrderId) is already paid for cpf+event. */
  existsOtherPaidOrderForCpfAndEvent(
    excludeOrderId: string,
    cpf: string,
    eventId: string,
  ): Promise<boolean>;
  existsOtherPaidOrderForForeignDocumentAndEvent(
    excludeOrderId: string,
    foreignDocument: string,
    eventId: string,
  ): Promise<boolean>;
  existsOtherPaidOrderForUserAndEvent(
    excludeOrderId: string,
    userId: string,
    eventId: string,
  ): Promise<boolean>;
  createCourtesyAttendee(attendee: InsertCourtesyAttendee): Promise<CourtesyAttendee>;

  // Email queue operations
  addEmailToQueue(email: InsertEmailQueue): Promise<EmailQueue>;
  getPendingEmails(): Promise<EmailQueue[]>;
  updateEmailStatus(id: string, status: string, processedAt?: Date): Promise<void>;

  // Courtesy link operations
  createCourtesyLink(link: InsertCourtesyLink): Promise<CourtesyLink>;
  getCourtesyLinkByCode(code: string): Promise<CourtesyLink | undefined>;
  getCourtesyLinksByCreator(userId: string, page: number, limit: number): Promise<{ links: CourtesyLink[]; total: number }>;
  updateCourtesyLink(id: string, updates: Partial<CourtesyLink>): Promise<CourtesyLink | undefined>;
  /** Validates ticketCount vs usedCount and updates; throws if link missing or invalid. */
  updateCourtesyLinkTicketCount(id: string, ticketCount: number): Promise<CourtesyLink>;
  incrementCourtesyLinkUsage(id: string, executor?: Pick<typeof db, "update">): Promise<void>;
  /** Paid courtesy orders for the event. One row per successful redeem. */
  countPaidCourtesyRedeems(eventId: string): Promise<number>;
  /** Sets every courtesy link for the event to inactive. */
  disableEventCourtesyLinks(eventId: string): Promise<void>;
  /**
   * Locks the event row, rejects when the attendee already holds a paid order,
   * the event is full or the courtesy cap is already hit, then inserts the
   * attendee and paid courtesy order. Disables links when this redeem fills the cap.
   */
  claimCourtesyRedeem(params: {
    eventId: string;
    linkId: string;
    userId: string;
    /** The attendee, never the redeeming account; `email` only for online events. */
    holder: { cpf: string | null; foreignDocument: string | null; email: string | null };
    registrationAnswers: RegistrationAnswer[];
    /** ADR-018 lead tag (already parsed); null = direct. */
    leadTag?: LeadTag | null;
    attendee: InsertCourtesyAttendee;
  }): Promise<
    | { ok: false; reason: CourtesyRedeemRejection }
    | { ok: true; order: Order; attendee: CourtesyAttendee }
  >;

  /** Pending only: clears QR/S3 then sets status cancelled (no participant email — see executeOrderCancel). */
  discardPendingOrder(orderId: string): Promise<CancelOrderResult>;
  /** Paid only: clears QR/S3 then sets status cancelled. */
  cancelPaidOrderAndInvalidateQr(orderId: string): Promise<CancelOrderResult>;

  /** Reverts one check-in (decrement amntUsed, sync qr flags). */
  undoOrderCheckIn(orderId: string): Promise<Order>;

  getCourtesyAttendeeById(id: string): Promise<CourtesyAttendee | undefined>;

  getEventPrintSetting(eventId: string): Promise<{ isEnabled: boolean }>;
  upsertEventPrintSetting(
    eventId: string,
    isEnabled: boolean,
    updatedBy: string,
  ): Promise<void>;
  createPrintJob(params: {
    eventId: string;
    orderId: string;
    displayName: string;
    companyLine?: string | null;
  }): Promise<PrintJob>;
  claimNextPrintJobForEvent(
    eventId: string,
    socketId: string,
  ): Promise<PrintJob | undefined>;
  completePrintJob(jobId: string, socketId: string): Promise<boolean>;
  failPrintJob(
    jobId: string,
    socketId: string,
    errorCode: string,
    message: string,
  ): Promise<{ ok: boolean; terminalFailure: boolean }>;
  getPrintJobById(id: string): Promise<PrintJob | undefined>;
  listPrintJobsForEvent(
    eventId: string,
    limit: number,
  ): Promise<PrintJob[]>;
  requeueJobOnSocketDisconnect(jobId: string, socketId: string): Promise<void>;
}

export class DatabaseStorage implements IStorage {
  // User operations
  async getUser(id: string): Promise<User | undefined> {
    const [user] = await db.select().from(users).where(eq(users.id, id));
    return user;
  }

  async getUserByEmail(email: string): Promise<User | undefined> {
    const normalized = email.trim().toLowerCase();
    const [user] = await db
      .select()
      .from(users)
      .where(sql`lower(${users.email}) = ${normalized}`);
    return user;
  }

  async getUserByCpf(cpf: string): Promise<User | undefined> {
    const [user] = await db.select().from(users).where(eq(users.cpf, cpf));
    return user;
  }

  async getUserByForeignDocument(foreignDocument: string): Promise<User | undefined> {
    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.foreignDocument, foreignDocument));
    return user;
  }

  async createUser(userData: InsertUser): Promise<User> {
    const [user] = await db
      .insert(users)
      .values({
        ...userData,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning();
    return user;
  }

  /**
   * ADR-017: the row a guest buyer becomes: no password yet, e-mail unverified. A unique
   * violation on the e-mail (a concurrent request) returns the row that won; anything
   * else is rethrown for the resolver to handle.
   */
  async createGuestUser(data: {
    email: string;
    name: string;
    phone: string;
    document: { isForeigner: boolean; cpf: string | null; foreignDocument: string | null } | null;
    address: string | null;
  }): Promise<{ user: User; created: boolean }> {
    try {
      const [user] = await db
        .insert(users)
        .values({
          email: data.email,
          name: data.name,
          phone: data.phone,
          password: null,
          emailVerified: false,
          isForeigner: data.document?.isForeigner ?? false,
          cpf: data.document?.cpf ?? null,
          foreignDocument: data.document?.foreignDocument ?? null,
          address: data.address,
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .returning();
      return { user, created: true };
    } catch (error) {
      if (isUsersEmailUniqueViolation(error)) {
        const winner = await this.getUserByEmail(data.email);
        if (winner) return { user: winner, created: false };
      }
      throw error;
    }
  }

  async updateUser(id: string, updates: Partial<User>): Promise<User | undefined> {
    const [user] = await db
      .update(users)
      .set({ ...updates, updatedAt: new Date() })
      .where(eq(users.id, id))
      .returning();
    return user;
  }

  async verifyUserEmail(id: string): Promise<boolean> {
    const [user] = await db
      .update(users)
      .set({ emailVerified: true, updatedAt: new Date() })
      .where(eq(users.id, id))
      .returning();
    return !!user;
  }

  async deleteUser(id: string): Promise<boolean> {
    // Delete user's orders first (due to foreign key constraint)
    await db.delete(orders).where(eq(orders.userId, id));
    
    // Then delete the user
    const result = await db.delete(users).where(eq(users.id, id));
    return (result.rowCount ?? 0) > 0;
  }

  // Event operations
  async getEvents(): Promise<Event[]> {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    
    return await db
      .select()
      .from(events)
      .where(eq(events.isActive, true))
      .orderBy(asc(events.date));
  }

  async getAllEventsForAdmin(): Promise<Event[]> {
    return await db.select().from(events).orderBy(asc(events.date));
  }

  async getAllEventsForAdminPaginated(
    page: number,
    limit: number,
  ): Promise<{ events: Event[]; total: number }> {
    const safePage = Math.max(1, Math.floor(page));
    const safeLimit = Math.min(100, Math.max(1, Math.floor(limit)));
    const offset = (safePage - 1) * safeLimit;

    const [countRow] = await db.select({ n: count() }).from(events);
    const total = Number(countRow?.n ?? 0);

    const list = await db
      .select()
      .from(events)
      .orderBy(desc(events.date))
      .limit(safeLimit)
      .offset(offset);

    return { events: list, total };
  }

  async getEvent(id: string): Promise<Event | undefined> {
    const [event] = await db.select().from(events).where(eq(events.id, id));
    return event;
  }

  async createEvent(eventData: InsertEvent): Promise<Event> {
    const [event] = await db
      .insert(events)
      .values({
        ...eventData,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning();
    return event;
  }

  async updateEvent(
    id: string,
    updates: Partial<Event>,
    opts: { touchUpdatedAt?: boolean; expectedUpdatedAt?: Date } = {},
  ): Promise<Event | undefined> {
    const touch = opts.touchUpdatedAt !== false;
    const [event] = await db
      .update(events)
      .set(touch ? { ...updates, updatedAt: new Date() } : updates)
      .where(
        opts.expectedUpdatedAt
          ? // date_trunc: rows never saved by the app keep now()'s microseconds, JS only has ms.
            and(
              eq(events.id, id),
              sql`date_trunc('milliseconds', ${events.updatedAt}) = ${opts.expectedUpdatedAt.toISOString()}::timestamp`,
            )
          : eq(events.id, id),
      )
      .returning();
    return event;
  }

  async deleteEvent(id: string): Promise<boolean> {
    return await db.transaction(async (tx) => {
      await tx.delete(orders).where(eq(orders.eventId, id));
      await tx.delete(courtesyLinks).where(eq(courtesyLinks.eventId, id));
      await tx.delete(certificates).where(eq(certificates.eventId, id));
      const result = await tx.delete(events).where(eq(events.id, id));
      return (result.rowCount ?? 0) > 0;
    });
  }

  // Order operations
  async getOrder(id: string): Promise<Order | undefined> {
    const [order] = await db.select().from(orders).where(eq(orders.id, id));
    return order;
  }

  async getOrdersByUser(
    userId: string,
    page: number = 1,
    limit: number = 10,
    options: { includeGuestOrders?: boolean } = {},
  ): Promise<{ orders: Omit<Order, "interestArea" | "registrationAnswers" | "leadTag">[]; total: number }> {
    const offset = (page - 1) * limit;
    // ADR-017: guest orders stay hidden until the account's e-mail is verified.
    const ownerFilter =
      options.includeGuestOrders === false
        ? and(eq(orders.userId, userId), eq(orders.placedAsGuest, false))
        : eq(orders.userId, userId);
    
    const ordersQuery = db
      .select({
        id: orders.id,
        userId: orders.userId,
        eventId: orders.eventId,
        status: orders.status,
        courtesyAttendeeId: orders.courtesyAttendeeId,
        cpf: orders.cpf,
        foreignDocument: orders.foreignDocument,
        paymentMethod: orders.paymentMethod,
        amount: orders.amount,
        asaasPaymentId: orders.asaasPaymentId,
        courtesyLinkId: orders.courtesyLinkId,
        qrCodeData: orders.qrCodeData,
        qr_code_s3_url: orders.qr_code_s3_url,
        placedAsGuest: orders.placedAsGuest,
        qrCodeUsed: orders.qrCodeUsed,
        maxUses: orders.maxUses,
        amntUsed: orders.amntUsed,
        qrCodeUsedAt: orders.qrCodeUsedAt,
        createdAt: orders.createdAt,
        updatedAt: orders.updatedAt,
        event: {
          id: events.id,
          title: events.title,
          description: events.description,
          date: events.date,
          location: events.location,
          price: events.price,
          imageUrl: events.imageUrl,
          modality: events.modality,
          meetingUrl: events.meetingUrl,
          meetingPassword: events.meetingPassword,
          whatsappGroupUrl: events.whatsappGroupUrl,
        },
      })
      .from(orders)
      .leftJoin(events, eq(orders.eventId, events.id))
      .where(ownerFilter)
      .orderBy(desc(orders.createdAt))
      .limit(limit)
      .offset(offset);

    const totalQuery = db
      .select({ value: count() })
      .from(orders)
      .where(ownerFilter);

    const [ordersResult, totalResult] = await Promise.all([ordersQuery, totalQuery]);
    
    return {
      orders: ordersResult,
      total: totalResult[0].value,
    };
  }
  

  async countPendingOrdersSince(params: { userId: string; eventId: string; since: Date; placedAsGuest: boolean }): Promise<number> {
    const [row] = await db
      .select({ value: count() })
      .from(orders)
      .where(
        and(
          eq(orders.userId, params.userId),
          eq(orders.eventId, params.eventId),
          eq(orders.status, "pending"),
          eq(orders.placedAsGuest, params.placedAsGuest),
          gte(orders.createdAt, params.since),
        ),
      );
    return row.value;
  }

  async userHasGuestOrder(userId: string): Promise<boolean> {
    const [row] = await db
      .select({ id: orders.id })
      .from(orders)
      .where(and(eq(orders.userId, userId), eq(orders.placedAsGuest, true)))
      .limit(1);
    return Boolean(row);
  }

  async createOrder(orderData: InsertOrder): Promise<Order> {
    const [order] = await db
      .insert(orders)
      .values({
        ...orderData,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning();
    return order;
  }

  async createCourtesyAttendee(attendee: InsertCourtesyAttendee): Promise<CourtesyAttendee> {
    const [newAttendee] = await db
      .insert(courtesyAttendees)
      .values(attendee)
      .returning();
    return newAttendee;
  }

  async updateOrder(id: string, updates: Partial<Order>): Promise<Order | undefined> {
    const [order] = await db
      .update(orders)
      .set({ ...updates, updatedAt: new Date() })
      .where(eq(orders.id, id))
      .returning();
    return order;
  }

  async claimPaidOrder(
    orderId: string,
    duplicatePolicy: DuplicatePaidPolicy,
    paymentId?: string | null,
  ): Promise<ClaimPaidOrderResult> {
    return db.transaction(async (tx) => {
      const [current] = await tx.select().from(orders).where(eq(orders.id, orderId));
      if (!current) return { outcome: "not_pending", status: null };
      // Same lock as createFreeSubscription/claimCourtesyRedeem: every paid claim of the
      // event is serialized, so two orders of one holder cannot both pass the check below.
      await tx.select({ id: events.id }).from(events).where(eq(events.id, current.eventId)).for("update");
      const [order] = await tx.select().from(orders).where(eq(orders.id, orderId));
      if (order.status === "paid") return { outcome: "already_paid" };
      if (order.status !== "pending") return { outcome: "not_pending", status: order.status };

      if (await this.existsOtherPaidOrderForHolder(order, tx)) {
        if (duplicatePolicy === "reject_only") return { outcome: "duplicate_rejected" };
        const [discarded] = await tx
          .update(orders)
          .set({ status: "cancelled", qrCodeData: null, qr_code_s3_url: null, updatedAt: new Date() })
          .where(and(eq(orders.id, orderId), eq(orders.status, "pending")))
          .returning({ id: orders.id });
        return discarded ? { outcome: "duplicate_discarded", order } : { outcome: "not_pending", status: null };
      }

      const [paid] = await tx
        .update(orders)
        // A lost card answer leaves the order without an id; the webhook that pays it fills it in.
        // COALESCE decides in the UPDATE itself: the order row is not locked above, so a concurrent
        // writer of the id must win over this one.
        .set({
          status: "paid",
          updatedAt: new Date(),
          ...(paymentId ? { asaasPaymentId: sql`COALESCE(${orders.asaasPaymentId}, ${paymentId})` } : {}),
        })
        .where(and(eq(orders.id, orderId), eq(orders.status, "pending")))
        .returning();
      if (!paid) return { outcome: "not_pending", status: null };
      if (paid.courtesyLinkId) await this.incrementCourtesyLinkUsage(paid.courtesyLinkId, tx);
      await this.incrementEventAttendees(paid.eventId, tx);
      return { outcome: "paid", order: paid };
    });
  }

  async cancelPendingOrder(orderId: string): Promise<boolean> {
    const rows = await db
      .update(orders)
      .set({ status: "cancelled", updatedAt: new Date() })
      .where(and(eq(orders.id, orderId), eq(orders.status, "pending")))
      .returning({ id: orders.id });
    return rows.length > 0;
  }

  /** Another paid order of the same holder: CPF, else passport, else the account. */
  private async existsOtherPaidOrderForHolder(order: Order, executor: Pick<typeof db, "select">): Promise<boolean> {
    if (order.cpf) {
      return this.existsOtherPaidOrderForCpfAndEvent(order.id, order.cpf, order.eventId, executor);
    }
    if (
      order.foreignDocument &&
      (await this.existsOtherPaidOrderForForeignDocumentAndEvent(order.id, order.foreignDocument, order.eventId, executor))
    ) {
      return true;
    }
    return this.existsOtherPaidOrderForUserAndEvent(order.id, order.userId, order.eventId, executor);
  }

  async getOrderByAsaasPaymentId(paymentId: string): Promise<Order | undefined> {
    const [order] = await db
      .select()
      .from(orders)
      .where(eq(orders.asaasPaymentId, paymentId));
    return order;
  }

  async isAlreadyRegisteredForEvent(
    params: {
      eventId: string;
      userId: string | null;
      cpf: string | null;
      foreignDocument: string | null;
      email: string | null;
    },
    executor: Pick<typeof db, "select"> = db,
  ): Promise<boolean> {
    const sameHolder = [];
    if (params.userId) {
      sameHolder.push(and(eq(orders.userId, params.userId), isNull(orders.courtesyAttendeeId)));
    }
    if (params.cpf) sameHolder.push(eq(orders.cpf, params.cpf));
    if (params.foreignDocument) sameHolder.push(eq(orders.foreignDocument, params.foreignDocument));
    if (params.email) {
      const email = params.email.trim().toLowerCase();
      sameHolder.push(
        inArray(
          orders.courtesyAttendeeId,
          executor.select({ id: courtesyAttendees.id }).from(courtesyAttendees).where(sql`lower(${courtesyAttendees.email}) = ${email}`),
        ),
        and(
          isNull(orders.courtesyAttendeeId),
          inArray(orders.userId, executor.select({ id: users.id }).from(users).where(sql`lower(${users.email}) = ${email}`)),
        ),
      );
    }
    if (sameHolder.length === 0) return false;
    const existing = await executor
      .select({ id: orders.id })
      .from(orders)
      .where(and(eq(orders.eventId, params.eventId), eq(orders.status, "paid"), or(...sameHolder)))
      .limit(1);
    return existing.length > 0;
  }

  async incrementEventAttendees(eventId: string, executor: Pick<typeof db, "update"> = db): Promise<void> {
    await executor
      .update(events)
      .set({ currentAttendees: sql`COALESCE(${events.currentAttendees}, 0) + 1` })
      .where(eq(events.id, eventId));
  }

  async createFreeSubscription(params: {
    holder: { userId: string; cpf: string | null; foreignDocument: string | null; email: string | null };
    order: InsertOrder;
  }): Promise<{ ok: true; order: Order } | { ok: false; reason: "already_registered" | "event_full" }> {
    return db.transaction(async (tx) => {
      // Same pattern as claimCourtesyRedeem: the event row lock serializes
      // inscriptions of one event, so the check below cannot be raced.
      const [locked] = await tx
        .select({ currentAttendees: events.currentAttendees, maxAttendees: events.maxAttendees })
        .from(events)
        .where(eq(events.id, params.order.eventId))
        .for("update");
      // Capacity is re-checked on the locked row: the route's read is older.
      if (locked && isEventFull({ price: "0", ...locked })) return { ok: false as const, reason: "event_full" as const };
      const alreadyRegistered = await this.isAlreadyRegisteredForEvent(
        { eventId: params.order.eventId, ...params.holder },
        tx,
      );
      if (alreadyRegistered) return { ok: false as const, reason: "already_registered" as const };

      const [order] = await tx
        .insert(orders)
        .values({ ...params.order, createdAt: new Date(), updatedAt: new Date() })
        .returning();
      await tx
        .update(events)
        .set({ currentAttendees: sql`COALESCE(${events.currentAttendees}, 0) + 1` })
        .where(eq(events.id, params.order.eventId));
      return { ok: true as const, order };
    });
  }

  async setUserIdentity(
    userId: string,
    identity: {
      document?: { isForeigner: boolean; cpf: string | null; foreignDocument: string | null };
      address?: string;
    },
    options: { guestOnly?: boolean } = {},
  ): Promise<
    | { ok: true; user: User }
    | { ok: false; reason: "document_already_set" | "document_taken" | "not_found" | "not_a_guest" }
  > {
    // guestOnly (ADR-017): an unauthenticated checkout may only write to a row that still
    // has no password when the UPDATE runs, so a concurrent claim/reset never receives it.
    const guestGuard = options.guestOnly ? [isNull(users.password)] : [];
    const addressPatch = identity.address !== undefined ? { address: identity.address } : {};
    try {
      if (identity.document) {
        const [claimed] = await db
          .update(users)
          .set({ ...identity.document, ...addressPatch, updatedAt: new Date() })
          .where(and(eq(users.id, userId), isNull(users.cpf), isNull(users.foreignDocument), ...guestGuard))
          .returning();
        if (claimed) return { ok: true, user: claimed };

        const current = await this.getUser(userId);
        if (!current) return { ok: false, reason: "not_found" };
        if (options.guestOnly && current.password) return { ok: false, reason: "not_a_guest" };
        const { isForeigner, cpf, foreignDocument } = identity.document;
        const sameDocument = isForeigner
          ? current.isForeigner === true && current.foreignDocument === foreignDocument
          : current.isForeigner !== true && current.cpf?.replace(/\D/g, "") === cpf?.replace(/\D/g, "");
        if (!sameDocument) return { ok: false, reason: "document_already_set" };
      }
      if (options.guestOnly) {
        const [updated] = await db
          .update(users)
          .set({ ...addressPatch, updatedAt: new Date() })
          .where(and(eq(users.id, userId), ...guestGuard))
          .returning();
        if (updated) return { ok: true, user: updated };
        const current = await this.getUser(userId);
        return { ok: false, reason: current ? "not_a_guest" : "not_found" };
      }
      const user = await this.updateUser(userId, addressPatch);
      return user ? { ok: true, user } : { ok: false, reason: "not_found" };
    } catch (error) {
      const code = (error as { code?: string; cause?: { code?: string } })?.code
        ?? (error as { cause?: { code?: string } })?.cause?.code;
      if (code === "23505") return { ok: false, reason: "document_taken" };
      throw error;
    }
  }

  async existsOtherPaidOrderForCpfAndEvent(
    excludeOrderId: string,
    cpf: string,
    eventId: string,
    executor: Pick<typeof db, "select"> = db,
  ): Promise<boolean> {
    const existingOrder = await executor
      .select({ id: orders.id })
      .from(orders)
      .where(
        and(
          eq(orders.cpf, cpf),
          eq(orders.eventId, eventId),
          eq(orders.status, "paid"),
          ne(orders.id, excludeOrderId),
        ),
      )
      .limit(1);

    return existingOrder.length > 0;
  }

  async existsOtherPaidOrderForForeignDocumentAndEvent(
    excludeOrderId: string,
    foreignDocument: string,
    eventId: string,
    executor: Pick<typeof db, "select"> = db,
  ): Promise<boolean> {
    const existingOrder = await executor
      .select({ id: orders.id })
      .from(orders)
      .where(
        and(
          eq(orders.foreignDocument, foreignDocument),
          eq(orders.eventId, eventId),
          eq(orders.status, "paid"),
          ne(orders.id, excludeOrderId),
        ),
      )
      .limit(1);
    return existingOrder.length > 0;
  }

  async existsOtherPaidOrderForUserAndEvent(
    excludeOrderId: string,
    userId: string,
    eventId: string,
    executor: Pick<typeof db, "select"> = db,
  ): Promise<boolean> {
    const existingOrder = await executor
      .select({ id: orders.id })
      .from(orders)
      .where(
        and(
          eq(orders.userId, userId),
          eq(orders.eventId, eventId),
          eq(orders.status, "paid"),
          ne(orders.id, excludeOrderId),
        ),
      )
      .limit(1);
    return existingOrder.length > 0;
  }

  // Email queue operations
  async addEmailToQueue(emailData: InsertEmailQueue): Promise<EmailQueue> {
    const [email] = await db
      .insert(emailQueue)
      .values({
        ...emailData,
        createdAt: new Date(),
      })
      .returning();
    return email;
  }

  async getPendingEmails(): Promise<EmailQueue[]> {
    return await db
      .select()
      .from(emailQueue)
      .where(eq(emailQueue.status, "pending"))
      .orderBy(emailQueue.createdAt);
  }

  async updateEmailStatus(id: string, status: string, processedAt?: Date): Promise<void> {
    await db
      .update(emailQueue)
      .set({ 
        status, 
        processedAt: processedAt || new Date(),
        attempts: sql`attempts + 1` 
      })
      .where(eq(emailQueue.id, id));
  }

  async deleteOrder(id: string): Promise<void> {
    await db.delete(orders).where(eq(orders.id, id));
  }

  async getPendingOrders(): Promise<Order[]> {
    return await db
      .select()
      .from(orders)
      .where(eq(orders.status, "pending"));
  }

  // Courtesy link operations
  async createCourtesyLink(linkData: InsertCourtesyLink): Promise<CourtesyLink> {
    const [link] = await db
      .insert(courtesyLinks)
      .values({
        ...linkData,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning();
    return link;
  }

  async getCourtesyLinkByCode(code: string): Promise<CourtesyLink | undefined> {
    const [link] = await db
      .select()
      .from(courtesyLinks)
      .where(eq(courtesyLinks.code, code));
    return link;
  }

  async getCourtesyLinksByCreator(userId: string, page: number = 1, limit: number = 10): Promise<{ links: CourtesyLink[]; total: number }> {
    const offset = (page - 1) * limit;

    const linksQuery = db
      .select()
      .from(courtesyLinks)
      .where(eq(courtesyLinks.createdBy, userId))
      .orderBy(desc(courtesyLinks.createdAt))
      .limit(limit)
      .offset(offset);

    const totalQuery = db
      .select({ value: count() })
      .from(courtesyLinks)
      .where(eq(courtesyLinks.createdBy, userId));

    const [linksResult, totalResult] = await Promise.all([linksQuery, totalQuery]);

    return {
      links: linksResult,
      total: totalResult[0].value,
    };
  }

  async updateCourtesyLink(id: string, updates: Partial<CourtesyLink>): Promise<CourtesyLink | undefined> {
    const [link] = await db
      .update(courtesyLinks)
      .set({ ...updates, updatedAt: new Date() })
      .where(eq(courtesyLinks.id, id))
      .returning();
    return link;
  }

  async updateCourtesyLinkTicketCount(id: string, ticketCount: number): Promise<CourtesyLink> {
    const [link] = await db.select().from(courtesyLinks).where(eq(courtesyLinks.id, id));
    if (!link) {
      throw new Error("LINK_NOT_FOUND");
    }
    const errMsg = validateCourtesyTicketCountUpdate({
      usedCount: link.usedCount ?? 0,
      nextTicketCount: ticketCount,
    });
    if (errMsg) {
      throw new Error(errMsg);
    }
    const [updated] = await db
      .update(courtesyLinks)
      .set({ ticketCount, updatedAt: new Date() })
      .where(eq(courtesyLinks.id, id))
      .returning();
    if (!updated) {
      throw new Error("LINK_NOT_FOUND");
    }
    return updated;
  }

  async incrementCourtesyLinkUsage(id: string, executor: Pick<typeof db, "update"> = db): Promise<void> {
    await executor
      .update(courtesyLinks)
      .set({ 
        usedCount: sql`used_count + 1`,
        updatedAt: new Date()
      })
      .where(eq(courtesyLinks.id, id));
  }

  async countPaidCourtesyRedeems(eventId: string): Promise<number> {
    const [row] = await db
      .select({ value: count() })
      .from(orders)
      .where(
        and(
          eq(orders.eventId, eventId),
          eq(orders.paymentMethod, "courtesy"),
          eq(orders.status, "paid"),
        ),
      );
    return row?.value ?? 0;
  }

  async disableEventCourtesyLinks(eventId: string): Promise<void> {
    await db
      .update(courtesyLinks)
      .set({ isActive: false, updatedAt: new Date() })
      .where(
        and(
          eq(courtesyLinks.eventId, eventId),
          sql`${courtesyLinks.isActive} IS DISTINCT FROM false`,
        ),
      );
  }

  async claimCourtesyRedeem(params: {
    eventId: string;
    linkId: string;
    userId: string;
    holder: { cpf: string | null; foreignDocument: string | null; email: string | null };
    registrationAnswers: RegistrationAnswer[];
    /** ADR-018 lead tag (already parsed); null = direct. */
    leadTag?: LeadTag | null;
    attendee: InsertCourtesyAttendee;
  }): Promise<
    | { ok: false; reason: CourtesyRedeemRejection }
    | { ok: true; order: Order; attendee: CourtesyAttendee }
  > {
    return db.transaction(async (tx) => {
      const [locked] = await tx
        .select({
          courtesyLimit: events.courtesyLimit,
          price: events.price,
          maxAttendees: events.maxAttendees,
          currentAttendees: events.currentAttendees,
        })
        .from(events)
        .where(eq(events.id, params.eventId))
        .for("update");
      if (!locked) return { ok: false, reason: "limit_reached" };

      // Both checks run on the locked row: concurrent redeems of one attendee
      // queue on the lock, and each sees the order the previous one inserted.
      const alreadyRegistered = await this.isAlreadyRegisteredForEvent(
        { eventId: params.eventId, userId: null, ...params.holder },
        tx,
      );
      if (alreadyRegistered) return { ok: false, reason: "already_registered" };
      if (isEventFull(locked)) return { ok: false, reason: "event_full" };

      const [row] = await tx
        .select({ value: count() })
        .from(orders)
        .where(
          and(
            eq(orders.eventId, params.eventId),
            eq(orders.paymentMethod, "courtesy"),
            eq(orders.status, "paid"),
          ),
        );
      const redeemed = row?.value ?? 0;
      if (isCourtesyLimitReached(redeemed, locked.courtesyLimit)) {
        await tx
          .update(courtesyLinks)
          .set({ isActive: false, updatedAt: new Date() })
          .where(eq(courtesyLinks.eventId, params.eventId));
        return { ok: false, reason: "limit_reached" };
      }

      const [attendee] = await tx
        .insert(courtesyAttendees)
        .values(params.attendee)
        .returning();
      const [order] = await tx
        .insert(orders)
        .values({
          userId: params.userId,
          eventId: params.eventId,
          cpf: attendee.cpf ?? null,
          foreignDocument: attendee.foreignDocument ?? null,
          paymentMethod: "courtesy",
          amount: "0.00",
          status: "paid",
          courtesyLinkId: params.linkId,
          courtesyAttendeeId: attendee.id,
          registrationAnswers: params.registrationAnswers,
          leadTag: params.leadTag ?? null,
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .returning();

      await tx
        .update(courtesyLinks)
        .set({
          usedCount: sql`used_count + 1`,
          updatedAt: new Date(),
        })
        .where(eq(courtesyLinks.id, params.linkId));

      await tx
        .update(events)
        .set({
          // Counter only: not an edit, so updated_at stays (see updateEvent).
          currentAttendees: sql`COALESCE(${events.currentAttendees}, 0) + 1`,
        })
        .where(eq(events.id, params.eventId));

      if (isCourtesyLimitReached(redeemed + 1, locked.courtesyLimit)) {
        await tx
          .update(courtesyLinks)
          .set({ isActive: false, updatedAt: new Date() })
          .where(eq(courtesyLinks.eventId, params.eventId));
      }

      return { ok: true, order, attendee };
    });
  }

  private async finalizeCancelOrderClearingQr(
    orderId: string,
    order: Order,
  ): Promise<CancelOrderResult> {
    if (order.qr_code_s3_url) {
      try {
        const key = s3Service.extractKeyFromUrl(order.qr_code_s3_url);
        await s3Service.deleteFile(key);
      } catch (s3Error) {
        console.error(`Erro ao deletar QR Code do S3 (Order ${orderId}):`, s3Error);
      }
    }

    const [updated] = await db
      .update(orders)
      .set({
        status: "cancelled",
        qrCodeData: null,
        qr_code_s3_url: null,
        updatedAt: new Date(),
      })
      .where(eq(orders.id, orderId))
      .returning();

    if (!updated) {
      return { ok: false, code: "not_found" };
    }
    return { ok: true, order: updated };
  }

  async discardPendingOrder(orderId: string): Promise<CancelOrderResult> {
    const order = await this.getOrder(orderId);
    if (!order) {
      return { ok: false, code: "not_found" };
    }
    if (order.status === "cancelled") {
      return { ok: false, code: "already_cancelled", order };
    }
    if (order.status !== "pending") {
      return { ok: false, code: "invalid_status", status: order.status };
    }
    return this.finalizeCancelOrderClearingQr(orderId, order);
  }

  async cancelPaidOrderAndInvalidateQr(
    orderId: string,
  ): Promise<CancelOrderResult> {
    const order = await this.getOrder(orderId);
    if (!order) {
      return { ok: false, code: "not_found" };
    }
    if (order.status === "cancelled") {
      return { ok: false, code: "already_cancelled", order };
    }
    if (order.status !== "paid") {
      return { ok: false, code: "invalid_status", status: order.status };
    }
    return this.finalizeCancelOrderClearingQr(orderId, order);
  }

  async undoOrderCheckIn(orderId: string): Promise<Order> {
    const order = await this.getOrder(orderId);
    if (!order) {
      throw new Error("Pedido não encontrado");
    }
    if (order.status === "cancelled") {
      throw new Error("Não é possível alterar presença de ingresso cancelado");
    }
    if ((order.amntUsed ?? 0) === 0) {
      throw new Error("Este ingresso não possui check-in para ser desmarcado");
    }
    const patch = buildUndoCheckInPatch(order);
    const [updated] = await db
      .update(orders)
      .set({
        ...patch,
        updatedAt: new Date(),
      })
      .where(eq(orders.id, orderId))
      .returning();
    if (!updated) {
      throw new Error("Pedido não encontrado");
    }
    return updated;
  }

  async getCourtesyAttendeeById(
    id: string,
  ): Promise<CourtesyAttendee | undefined> {
    const [a] = await db
      .select()
      .from(courtesyAttendees)
      .where(eq(courtesyAttendees.id, id));
    return a;
  }

  async getEventPrintSetting(eventId: string): Promise<{ isEnabled: boolean }> {
    const [row] = await db
      .select()
      .from(eventPrintSettings)
      .where(eq(eventPrintSettings.eventId, eventId));
    if (!row) {
      return { isEnabled: false };
    }
    return { isEnabled: row.isEnabled ?? false };
  }

  async upsertEventPrintSetting(
    eventId: string,
    isEnabled: boolean,
    updatedBy: string,
  ): Promise<void> {
    const now = new Date();
    await db
      .insert(eventPrintSettings)
      .values({
        eventId,
        isEnabled,
        updatedBy,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: eventPrintSettings.eventId,
        set: {
          isEnabled,
          updatedBy,
          updatedAt: now,
        },
      });
  }

  async createPrintJob(params: {
    eventId: string;
    orderId: string;
    displayName: string;
    companyLine?: string | null;
  }): Promise<PrintJob> {
    const now = new Date();
    const [row] = await db
      .insert(printJobs)
      .values({
        eventId: params.eventId,
        orderId: params.orderId,
        displayName: params.displayName,
        companyLine:
          params.companyLine?.trim() ? params.companyLine.trim().slice(0, 255) : null,
        status: "pending",
        attempts: 0,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (!row) {
      throw new Error("PRINT_JOB_INSERT_FAILED");
    }
    return row;
  }

  async claimNextPrintJobForEvent(
    eventId: string,
    socketId: string,
  ): Promise<PrintJob | undefined> {
    const maxA = MAX_PRINT_ATTEMPTS;
    const result = (await db.execute(sql`
      UPDATE print_jobs AS pj
      SET
        status = 'processing',
        locked_by_socket_id = ${socketId},
        updated_at = NOW()
      FROM (
        SELECT pj2.id
        FROM print_jobs pj2
        WHERE pj2.status = 'pending'
          AND pj2.attempts < ${maxA}
          AND pj2.event_id = ${eventId}
        ORDER BY pj2.created_at ASC
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      ) AS sub
      WHERE pj.id = sub.id
      RETURNING pj.id,
        pj.event_id AS "eventId",
        pj.order_id AS "orderId",
        pj.display_name AS "displayName",
        pj.company_line AS "companyLine",
        pj.status,
        pj.attempts,
        pj.locked_by_socket_id AS "lockedBySocketId",
        pj.last_error_code AS "lastErrorCode",
        pj.last_error_message AS "lastErrorMessage",
        pj.created_at AS "createdAt",
        pj.updated_at AS "updatedAt",
        pj.completed_at AS "completedAt"
    `)) as { rows: PrintJob[] };
    return result.rows?.[0];
  }

  async completePrintJob(jobId: string, socketId: string): Promise<boolean> {
    const [row] = await db
      .update(printJobs)
      .set({
        status: "completed",
        completedAt: new Date(),
        lockedBySocketId: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(printJobs.id, jobId),
          eq(printJobs.lockedBySocketId, socketId),
        ),
      )
      .returning();
    return !!row;
  }

  async failPrintJob(
    jobId: string,
    socketId: string,
    errorCode: string,
    message: string,
  ): Promise<{ ok: boolean; terminalFailure: boolean }> {
    const job = await this.getPrintJobById(jobId);
    if (!job || job.lockedBySocketId !== socketId) {
      return { ok: false, terminalFailure: false };
    }
    const now = new Date();
    const nextState = nextStateAfterPrintFailure(job.attempts ?? 0);
    if (nextState.status === "failed") {
      await db
        .update(printJobs)
        .set({
          status: "failed",
          attempts: nextState.attempts,
          lastErrorCode: errorCode,
          lastErrorMessage: message,
          lockedBySocketId: null,
          updatedAt: now,
        })
        .where(eq(printJobs.id, jobId));
      return { ok: true, terminalFailure: true };
    }
    await db
      .update(printJobs)
      .set({
        status: "pending",
        attempts: nextState.attempts,
        lastErrorCode: errorCode,
        lastErrorMessage: message,
        lockedBySocketId: null,
        updatedAt: now,
      })
      .where(eq(printJobs.id, jobId));
    return { ok: true, terminalFailure: false };
  }

  async getPrintJobById(id: string): Promise<PrintJob | undefined> {
    const [row] = await db.select().from(printJobs).where(eq(printJobs.id, id));
    return row;
  }

  async listPrintJobsForEvent(
    eventId: string,
    limit: number,
  ): Promise<PrintJob[]> {
    return await db
      .select()
      .from(printJobs)
      .where(eq(printJobs.eventId, eventId))
      .orderBy(desc(printJobs.createdAt))
      .limit(Math.min(200, Math.max(1, limit)));
  }

  async requeueJobOnSocketDisconnect(
    jobId: string,
    socketId: string,
  ): Promise<void> {
    await db
      .update(printJobs)
      .set({
        status: "pending",
        lockedBySocketId: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(printJobs.id, jobId),
          eq(printJobs.lockedBySocketId, socketId),
          eq(printJobs.status, "processing"),
        ),
      );
  }

  async addMassSendJobToQueue(jobData: {
    csvData: string;
    attachmentData: string | null;
    createdBy: string;
  }) {
    const newJob = {
      // ID is removed, database will generate it
      status: 'pending' as const,
      csvData: jobData.csvData,
      attachmentData: jobData.attachmentData,
      createdBy: jobData.createdBy,
    };
    // Use 'db' instead of 'this.db'
    const [insertedJob] = await db.insert(massSendJobs).values(newJob).returning();
    return insertedJob;
  }

/**
 * Gets pending mass-send jobs for the worker to process.
 * This is called by your new worker.
 */
async getPendingMassSendJobs(limit: number = 5) {
  return db
    .select()
    .from(massSendJobs)
    .where(eq(massSendJobs.status, 'pending'))
    .orderBy(asc(massSendJobs.createdAt))
    .limit(limit);
}

/**
 * Updates the status of a specific mass-send job.
 * This is called by your new worker.
 */
  async updateMassSendJobStatus(jobId: string, status: 'processing' | 'completed' | 'failed') {
    return db
      .update(massSendJobs)
      .set({
        status: status,
        updatedAt: new Date(),
      })
      .where(eq(massSendJobs.id, jobId));
  }

  async getReminderTemplate(eventId: string): Promise<{
    body: string;
    subject: string;
  } | null> {
    const [row] = await db
      .select({
        body: reminderTemplates.body,
        subject: reminderTemplates.subject,
      })
      .from(reminderTemplates)
      .where(eq(reminderTemplates.eventId, eventId));
    return row ?? null;
  }

  async upsertReminderTemplate(
    eventId: string,
    body: string,
    subject?: string,
  ): Promise<void> {
    await db
      .insert(reminderTemplates)
      .values({
        eventId,
        body,
        subject: subject ?? "",
      })
      .onConflictDoUpdate({
        target: reminderTemplates.eventId,
        set: {
          body,
          ...(subject !== undefined ? { subject } : {}),
          updatedAt: new Date(),
        },
      });
  }

  async addReminderJobToQueue(jobData: {
    eventId: string;
    attachmentData: string | null;
    createdBy: string;
  }) {
    const [job] = await db
      .insert(reminderJobs)
      .values({
        status: "pending" as const,
        eventId: jobData.eventId,
        attachmentData: jobData.attachmentData,
        createdBy: jobData.createdBy,
      })
      .returning();
    return job;
  }

  async getPendingReminderJobs(limit = 1) {
    return db
      .select()
      .from(reminderJobs)
      .where(eq(reminderJobs.status, "pending"))
      .orderBy(asc(reminderJobs.createdAt))
      .limit(limit);
  }

  async updateReminderJobStatus(jobId: string, status: "processing" | "completed" | "failed") {
    return db
      .update(reminderJobs)
      .set({ status, updatedAt: new Date() })
      .where(eq(reminderJobs.id, jobId));
  }

  async getCommunicateTemplate(eventId: string): Promise<{
    body: string;
    subject: string;
  } | null> {
    const [row] = await db
      .select({
        body: communicateTemplates.body,
        subject: communicateTemplates.subject,
      })
      .from(communicateTemplates)
      .where(eq(communicateTemplates.eventId, eventId));
    return row ?? null;
  }

  async upsertCommunicateTemplate(
    eventId: string,
    body: string,
    subject?: string,
  ): Promise<void> {
    await db
      .insert(communicateTemplates)
      .values({
        eventId,
        body,
        subject: subject ?? "",
      })
      .onConflictDoUpdate({
        target: communicateTemplates.eventId,
        set: {
          body,
          ...(subject !== undefined ? { subject } : {}),
          updatedAt: new Date(),
        },
      });
  }

  async addCommunicateJobToQueue(jobData: {
    eventId: string;
    recipientMode: CommunicateRecipientMode;
    attachmentData: string | null;
    createdBy: string;
  }) {
    const [job] = await db
      .insert(communicateJobs)
      .values({
        status: "pending" as const,
        eventId: jobData.eventId,
        recipientMode: jobData.recipientMode,
        attachmentData: jobData.attachmentData,
        createdBy: jobData.createdBy,
      })
      .returning();
    return job;
  }

  async getPendingCommunicateJobs(limit = 1) {
    return db
      .select()
      .from(communicateJobs)
      .where(eq(communicateJobs.status, "pending"))
      .orderBy(asc(communicateJobs.createdAt))
      .limit(limit);
  }

  async updateCommunicateJobStatus(
    jobId: string,
    status: "processing" | "completed" | "failed",
  ) {
    return db
      .update(communicateJobs)
      .set({ status, updatedAt: new Date() })
      .where(eq(communicateJobs.id, jobId));
  }

  /**
   * Paid orders only (free amount-0 orders are paid too); one entry per distinct
   * e-mail (first row wins). A courtesy order is addressed to the attendee (the
   * person who holds the ticket), not to the account that redeemed it, so the
   * attendee's e-mail and name win when present.
   */
  async listCommunicateParticipantRecipients(
    eventId: string,
  ): Promise<{ email: string; name: string }[]> {
    const rows = await db
      .select({
        email: users.email,
        name: users.name,
        attendeeEmail: courtesyAttendees.email,
        attendeeName: courtesyAttendees.name,
      })
      .from(orders)
      .innerJoin(users, eq(orders.userId, users.id))
      .leftJoin(courtesyAttendees, eq(orders.courtesyAttendeeId, courtesyAttendees.id))
      .where(
        and(eq(orders.eventId, eventId), eq(orders.status, "paid")),
      )
      .orderBy(
        asc(sql`coalesce(nullif(trim(${courtesyAttendees.name}), ''), ${users.name})`),
        // Tie-break so "first row wins" picks the same name on every run.
        asc(orders.createdAt),
        asc(orders.id),
      );

    const seen = new Set<string>();
    const out: { email: string; name: string }[] = [];
    for (const r of rows) {
      const attendeeEmail = (r.attendeeEmail ?? "").trim();
      const email = attendeeEmail || (r.email ?? "").trim();
      if (!email) continue;
      const key = email.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const name = attendeeEmail
        ? (r.attendeeName ?? "").trim() || r.name
        : r.name;
      out.push({ email, name });
    }
    return out;
  }

  /** Same eligibility as reminder “resgate pendente”: active links with remaining slots and recipient e-mail. */
  async listCommunicateUnredeemedRecipients(
    eventId: string,
  ): Promise<{ email: string; name: string }[]> {
    const allLinks = await this.getEligibleReminderLinks(eventId);
    const eligible = filterEligibleReminderLinks(allLinks);
    const deduped = deduplicateReminderLinksByEmail(eligible);
    return deduped
      .filter((l) => (l.recipientEmail ?? "").trim().length > 0)
      .map((l) => ({
        email: l.recipientEmail!.trim(),
        name: l.recipientName ?? "",
      }));
  }

  async getCommunicateRecipientCounts(eventId: string): Promise<{
    participants: number;
    unredeemed: number;
    participantsAndUnredeemed: number;
  }> {
    const participants = await this.listCommunicateParticipantRecipients(eventId);
    const unredeemed = await this.listCommunicateUnredeemedRecipients(eventId);
    const keys = new Set<string>();
    for (const p of participants) keys.add(p.email.toLowerCase());
    for (const u of unredeemed) keys.add(u.email.toLowerCase());
    return {
      participants: participants.length,
      unredeemed: unredeemed.length,
      participantsAndUnredeemed: keys.size,
    };
  }

  async resolveCommunicateRecipients(
    eventId: string,
    mode: CommunicateRecipientMode,
  ): Promise<{ email: string; name: string }[]> {
    const participants = await this.listCommunicateParticipantRecipients(eventId);
    if (mode === "participants") return participants;

    const unredeemed = await this.listCommunicateUnredeemedRecipients(eventId);
    if (mode === "unredeemed_only") return unredeemed;

    const byKey = new Map<string, { email: string; name: string }>();
    for (const p of participants) {
      const k = p.email.toLowerCase();
      if (!byKey.has(k)) byKey.set(k, { email: p.email, name: p.name });
    }
    for (const u of unredeemed) {
      const k = u.email.toLowerCase();
      if (!byKey.has(k)) byKey.set(k, { email: u.email, name: u.name });
    }
    return Array.from(byKey.values());
  }

  async getEligibleReminderLinks(eventId: string) {
    return db
      .select({
        id: courtesyLinks.id,
        eventId: courtesyLinks.eventId,
        code: courtesyLinks.code,
        recipientEmail: courtesyLinks.recipientEmail,
        recipientName: courtesyLinks.recipientName,
        ticketCount: courtesyLinks.ticketCount,
        usedCount: courtesyLinks.usedCount,
        isActive: courtesyLinks.isActive,
        overridePrice: courtesyLinks.overridePrice,
        createdAt: courtesyLinks.createdAt,
      })
      .from(courtesyLinks)
      .where(
        and(
          eq(courtesyLinks.eventId, eventId),
          eq(courtesyLinks.isActive, true),
        ),
      );
  }

  /** Sum of max(0, ticketCount - usedCount) over active FREE cortesy links only (exclude promotional override_price rows). */
  async getCourtesyUnredeemedSlotTotalForEvent(eventId: string): Promise<number> {
    const [row] = await db
      .select({
        total: sql<number>`COALESCE(SUM(GREATEST(${courtesyLinks.ticketCount} - COALESCE(${courtesyLinks.usedCount}, 0), 0)), 0)`,
      })
      .from(courtesyLinks)
      .where(
        and(
          eq(courtesyLinks.eventId, eventId),
          eq(courtesyLinks.isActive, true),
          isNull(courtesyLinks.overridePrice),
        ),
      );
    const n = row?.total;
    return typeof n === "bigint" ? Number(n) : Number(n ?? 0);
  }
}

export const storage = new DatabaseStorage();
