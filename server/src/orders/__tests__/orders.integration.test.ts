import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { HttpException } from "@nestjs/common";
import type { ResultSetHeader, RowDataPacket } from "mysql2/promise";

const prisma = require("#src/database/prisma/client");
import { OrdersController } from "../orders.controller";
import { OrdersRepository } from "../orders.repository";
import { NestOrdersService } from "../orders.service";
import { NestOrdersCancellationService } from "../orders-cancellation.service";
import { CheckoutReservationRepository } from "../checkout-reservation.repository";
import { CheckoutReservationService, ExistingPayOSAttemptReplayError } from "../checkout-reservation.service";
import { PaymentAttemptRepository } from "../../payments/payment-attempt.repository";
import { PaymentAttemptService } from "../../payments/payment-attempt.service";
import { PaymentReconciliationRepository } from "../../payments/payment-reconciliation.repository";
import { PaymentReconciliationService } from "../../payments/payment-reconciliation.service";
import { deliveryCheckout } from "../../shipping/__tests__/checkout-fixture";
import { PromotionsRepository } from "../../promotions/promotions.repository";
import { ProductAttributesRepository } from "../../products/product-attributes.repository";
import { ShippingRepository } from "../../shipping/shipping.repository";
import { TasksRepository } from "../../operations/tasks.repository";
import { TasksService } from "../../operations/tasks.service";
import {
    cleanupTestData,
    closeIntegrationPools,
    createTestOrder,
    createTestProduct,

    createTestUser,
    integrationPool,
    integrationPrefix,
    type TestUser,
} from "../../database/__tests__/integration-database";

const customerRequest = (id: string) => ({ user: { id, role: "customer" } }) as never;

function buildOrdersService() {
    const orderTimelineService = {
        getTimeline: vi.fn().mockResolvedValue([]),
        recordTimelineEvent: vi.fn(),
        createTimelineEventInTransaction: vi.fn().mockResolvedValue(undefined),
    };
    const inventoryService = {
        recordMovements: vi.fn(),
        createMovementsInTransaction: vi.fn().mockResolvedValue(undefined),
    };
    const notificationsService = { notifyOrderPlaced: vi.fn(), notifyOrderStatus: vi.fn() };
    const repository = new OrdersRepository(new PromotionsRepository());
    const ordersService = new NestOrdersService(
        repository,
        orderTimelineService as never,
        {} as never,
        inventoryService as never,
        notificationsService as never,
        new CheckoutReservationRepository(),
        new PromotionsRepository(),
        new ProductAttributesRepository(),
        new NestOrdersCancellationService(repository, orderTimelineService as never, inventoryService as never),
        new ShippingRepository(),
    );

    return { ordersService, orderTimelineService, inventoryService, notificationsService };
}

function checkoutFixture(productId: number) {
    const attempts = new PaymentAttemptService(new PaymentAttemptRepository());
    const quote = {
        validateQuote: vi.fn().mockResolvedValue({
            pricing: { itemsSubtotal: 10, merchandiseDiscount: 0, shippingFee: 0, payableTotal: 10 },
            delivery: { provider: "INTERNAL", address: deliveryCheckout.deliveryAddress },
        }),
    };
    const reservations = new CheckoutReservationService(
        new CheckoutReservationRepository(), new PromotionsRepository(), quote as never,
        undefined, attempts, { enqueue: vi.fn() } as never,
    );
    const cart = (uid: string) => ({
        uid, authoritativeCart: [{ product_id: productId, product_name: "Test item", quantity: 1, price: 10 }],
        authoritativeTotalPrice: 10, discount: 0, shippingAddress: "Test address",
        deliveryCheckout: { ...deliveryCheckout, quoteIdentity: { kind: "authenticated" as const, userId: uid } },
    });
    return { attempts, reservations, cart };
}

describe("orders database integration", () => {
    let owner: TestUser;
    let attacker: TestUser;
    let ownedOrderId: number;

    beforeAll(async () => {
        owner = await createTestUser("owner");
        attacker = await createTestUser("attacker");
        ownedOrderId = await createTestOrder(owner.id);
    });

    afterAll(async () => {
        await cleanupTestData();
        await prisma.$disconnect();
        await closeIntegrationPools();
    });

    it("integration loads an order from MySQL but rejects another customer's request", async () => {
        const { ordersService } = buildOrdersService();
        const controller = new OrdersController(ordersService);

        const ownerResponse = await controller.getOrderDetail(String(ownedOrderId), customerRequest(owner.id));
        expect(ownerResponse.order.user_id).toBe(owner.id);

        const rejection = await controller
            .getOrderDetail(String(ownedOrderId), customerRequest(attacker.id))
            .catch((error) => error);

        expect(rejection).toBeInstanceOf(HttpException);
        expect(rejection.getStatus()).toBe(404);
    });

    it("integration resolves a public UUID to the same order and preserves ownership", async () => {
        const { ordersService, orderTimelineService } = buildOrdersService();
        const controller = new OrdersController(ordersService);
        const numeric = await controller.getOrderDetail(String(ownedOrderId), customerRequest(owner.id));
        const publicId = numeric.order.public_id!;
        expect(publicId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        const publicResponse = await controller.getOrderDetail(publicId, customerRequest(owner.id));
        expect(publicResponse.order).toMatchObject({ id: ownedOrderId, public_id: publicId, user_id: owner.id });
        expect(orderTimelineService.getTimeline).toHaveBeenCalledWith(ownedOrderId, expect.objectContaining({ id: ownedOrderId }));
        await expect(controller.getOrderDetail(publicId, customerRequest(attacker.id))).rejects.toMatchObject({ status: 404 });
    });

    it("integration rolls back a Prisma transaction instead of persisting partial data", async () => {
        const productName = `${integrationPrefix}-prisma-rollback`;

        await expect(
            prisma.$transaction(async (transaction) => {
                await transaction.$executeRaw`
                    INSERT INTO products
                        (name, description, category_id, brand_id, sku, price, sale_price, stock, main_image, specifications, created_at, updated_at)
                    VALUES (${productName}, ${"Prisma transaction test"}, ${1}, ${1}, ${`${integrationPrefix}-rollback`.slice(0, 64)}, ${10}, ${null}, ${1}, ${null}, ${null}, UTC_TIMESTAMP(), UTC_TIMESTAMP())
                `;
                throw new Error("integration rollback");
            }),
        ).rejects.toThrow("integration rollback");

        const [rows] = await integrationPool.execute<Array<RowDataPacket & { id: number }>>(
            "SELECT id FROM products WHERE name = ?",
            [productName],
        );
        expect(rows).toHaveLength(0);
    });

    it("integration allows only one last-unit reservation until its deadline passes", async () => {
        const productId = await createTestProduct("last-unit", 1);
        const { reservations, cart } = checkoutFixture(productId);
        const results = await Promise.allSettled([owner, attacker].map(user => reservations.reserveInventory(cart(user.id))));
        const winners = results.filter(result => result.status === "fulfilled");
        expect(winners).toHaveLength(1);
        expect(results.find(result => result.status === "rejected")?.reason).toMatchObject({
            statusCode: 409, details: { productId, availableStock: 0 },
        });
        expect(await reservations.getAvailableQuantity(productId)).toBe(0);
        await integrationPool.execute(
            "UPDATE pending_checkouts SET expires_at = UTC_TIMESTAMP() - INTERVAL 1 SECOND WHERE id = ?",
            [winners[0].value.pendingCheckoutId],
        );
        expect(await reservations.getAvailableQuantity(productId)).toBe(1);
        await reservations.reserveInventory(cart(owner.id));
        expect(await reservations.getAvailableQuantity(productId)).toBe(0);
    });

    it("integration processes concurrent PayOS deliveries and a later replay exactly once", async () => {
        const productId = await createTestProduct("payos-replay", 1);
        const { reservations, attempts, cart } = checkoutFixture(productId);
        const { ordersService, notificationsService } = buildOrdersService();
        const reconciliation = new PaymentReconciliationService(
            new PaymentReconciliationRepository(), ordersService, undefined, attempts,
        );
        const input = cart(owner.id);
        const claim = { owner: input.deliveryCheckout.quoteIdentity, idempotencyKey: integrationPrefix, request: input };
        const { paymentAttempt, pendingCheckoutId } = await reservations.reservePayOSInventory(input, claim);
        const data = {
            orderCode: Number(paymentAttempt.providerOrderCode), paymentLinkId: integrationPrefix,
            amount: 10, currency: "VND", reference: integrationPrefix, code: "00",
        };
        try {
            await expect(reservations.reservePayOSInventory(input, claim)).rejects.toBeInstanceOf(ExistingPayOSAttemptReplayError);
            const deliver = () => reconciliation.handleVerifiedPayOSWebhook({ data });
            const results = await Promise.all([deliver(), deliver()]);
            const processed = results.filter(result => result.kind === "processed");
            expect(processed).toHaveLength(1);
            // A racing delivery can see a live lease or the committed terminal state.
            expect(results.some(result => result.kind === "retryable" || result.kind === "duplicate")).toBe(true);
            await expect(deliver()).resolves.toMatchObject({ kind: "duplicate", httpStatus: 200, eventId: processed[0].eventId });
            const [rows] = await integrationPool.execute<RowDataPacket[]>(
                `SELECT a.order_id, a.payment_state, a.order_state, pc.status, p.stock, oi.quantity,
                        op.status AS ledger_status, op.currency, e.attempt_count, e.status AS event_status
                 FROM payment_attempts a JOIN pending_checkouts pc ON pc.id = a.pending_checkout_id
                 JOIN order_items oi ON oi.order_id = a.order_id JOIN products p ON p.id = oi.product_id
                 JOIN order_payments op ON op.order_id = a.order_id
                 JOIN payment_webhook_events e ON e.order_code = a.provider_order_code
                 WHERE pc.id = ? AND p.id = ?`, [pendingCheckoutId, productId],
            );
            expect(rows).toEqual([{
                order_id: processed[0].orderId, payment_state: "PAID", order_state: "CREATED",
                status: "CONSUMED", stock: 0, quantity: 1, ledger_status: "paid", currency: "VND",
                attempt_count: 1, event_status: "PROCESSED",
            }]);
            expect(notificationsService.notifyOrderPlaced).toHaveBeenCalledTimes(1);
        } finally {
            await integrationPool.execute("DELETE FROM payment_webhook_events WHERE payment_link_id = ?", [data.paymentLinkId]);
            await integrationPool.execute("DELETE FROM payment_attempt_observations WHERE attempt_id = ?", [paymentAttempt.id]);
            await integrationPool.execute("DELETE FROM payment_attempts WHERE id = ?", [paymentAttempt.id]);
            await integrationPool.execute("DELETE FROM shipments WHERE order_id IN (SELECT id FROM orders WHERE user_id = ?)", [owner.id]);
            await integrationPool.execute("DELETE FROM cod_settlements WHERE order_id IN (SELECT id FROM orders WHERE user_id = ?)", [owner.id]);
        }
    });

    it("integration preserves the paid review and hold when a late PayOS receipt races a cancellation lookup", async () => {
        const customer = await createTestUser("payos-late");
        const productId = await createTestProduct("payos-late", 1);
        const { reservations, attempts, cart } = checkoutFixture(productId);
        const { ordersService } = buildOrdersService();
        const input = cart(customer.id);
        const receiptReference = `${integrationPrefix}-late`;
        const { paymentAttempt, pendingCheckoutId } = await reservations.reservePayOSInventory(input, {
            owner: input.deliveryCheckout.quoteIdentity, idempotencyKey: receiptReference, request: input,
        });
        const data = {
            orderCode: Number(paymentAttempt.providerOrderCode), paymentLinkId: receiptReference,
            amount: 10, currency: "VND", reference: receiptReference, code: "00",
        };
        const lookupStarted = Promise.withResolvers<void>();
        const releaseLookup = Promise.withResolvers<void>();
        // Pause only the external PayOS boundary while the webhook commits on real MySQL.
        const getPaymentLink = vi.fn(async () => {
            lookupStarted.resolve();
            await releaseLookup.promise;
            return { ...data, amountPaid: 0, status: "CANCELLED" };
        });
        const reconciliation = new PaymentReconciliationService(
            new PaymentReconciliationRepository(), ordersService, { getPaymentLink } as never,
            attempts, new TasksService(new TasksRepository()),
        );
        const taskInput = { pendingCheckoutId, attemptId: paymentAttempt.id };
        let cancellation: ReturnType<typeof reconciliation.cancelPendingCheckoutForTask> | undefined;

        try {
            expect(await reservations.getAvailableQuantity(productId)).toBe(0);
            await expect(reconciliation.requestOwnedCancellation(paymentAttempt.id, input.deliveryCheckout.quoteIdentity))
                .resolves.toMatchObject({ accepted: true, orderId: null });
            cancellation = reconciliation.cancelPendingCheckoutForTask(taskInput);
            await Promise.race([
                lookupStarted.promise,
                cancellation.then(() => { throw new Error("Cancellation ended before the PayOS lookup"); }),
            ]);
            expect(getPaymentLink).toHaveBeenCalledTimes(1);
            expect(getPaymentLink).toHaveBeenCalledWith({ orderCode: data.orderCode });

            const late = await reconciliation.handleVerifiedPayOSWebhook({ data });
            expect(late).toMatchObject({ kind: "mismatch", httpStatus: 200 });
            releaseLookup.resolve();
            await expect(cancellation).resolves.toMatchObject({ outcome: "MISMATCH" });
            await expect(reconciliation.handleVerifiedPayOSWebhook({ data }))
                .resolves.toMatchObject({ kind: "duplicate", httpStatus: 200, eventId: late.eventId });

            const [rows] = await integrationPool.execute<RowDataPacket[]>(
                `SELECT a.order_id, a.payment_state, a.order_state, a.resolution_state,
                        a.verified_received_amount_vnd, pc.status, pc.consumed_at, r.quantity, p.stock,
                        e.status AS event_status, e.attempt_count,
                        (SELECT COUNT(*) FROM orders o WHERE o.user_id = pc.user_id) AS order_count,
                        (SELECT COUNT(*) FROM order_payments op JOIN orders o ON o.id = op.order_id
                         WHERE o.user_id = pc.user_id) AS ledger_count,
                        (SELECT COUNT(*) FROM payment_attempt_observations obs
                         WHERE obs.attempt_id = a.id AND obs.source = 'WEBHOOK') AS webhook_count,
                        (SELECT COUNT(*) FROM operations_tasks t WHERE t.kind = 'PAYOS_RECONCILE'
                         AND t.business_key = CONCAT('payos:', a.id, ':webhook:', e.id, ':0')) AS recovery_count
                 FROM payment_attempts a JOIN pending_checkouts pc ON pc.id = a.pending_checkout_id
                 JOIN inventory_reservations r ON r.pending_checkout_id = pc.id
                 JOIN products p ON p.id = r.product_id
                 JOIN payment_webhook_events e ON e.order_code = a.provider_order_code
                 WHERE a.id = ? AND p.id = ?`, [paymentAttempt.id, productId],
            );
            expect(rows).toHaveLength(1);
            expect(rows[0]).toMatchObject({
                order_id: null, payment_state: "PAID", order_state: "REVIEW_REQUIRED", resolution_state: "OPEN",
                status: "PENDING", consumed_at: null, quantity: 1, stock: 1,
                event_status: "MISMATCH", attempt_count: 1,
            });
            expect(Number(rows[0].verified_received_amount_vnd)).toBe(10);
            expect(Number(rows[0].order_count)).toBe(0);
            expect(Number(rows[0].ledger_count)).toBe(0);
            expect(Number(rows[0].webhook_count)).toBe(1);
            expect(Number(rows[0].recovery_count)).toBe(1);
            expect(await reservations.getAvailableQuantity(productId)).toBe(0);
        } finally {
            releaseLookup.resolve();
            await cancellation?.catch(() => undefined);
            await integrationPool.execute("DELETE FROM operations_tasks WHERE business_key LIKE ?", [`payos:${paymentAttempt.id}:%`]);
            await integrationPool.execute("DELETE FROM payment_webhook_events WHERE payment_link_id = ?", [receiptReference]);
            await integrationPool.execute("DELETE FROM payment_attempt_observations WHERE attempt_id = ?", [paymentAttempt.id]);
            await integrationPool.execute("DELETE FROM payment_attempts WHERE id = ?", [paymentAttempt.id]);
            await integrationPool.execute("DELETE FROM shipments WHERE order_id IN (SELECT id FROM orders WHERE user_id = ?)", [customer.id]);
            await integrationPool.execute("DELETE FROM cod_settlements WHERE order_id IN (SELECT id FROM orders WHERE user_id = ?)", [customer.id]);
        }
    });

    it("integration excludes the paid checkout's expired hold but preserves other active inventory holds", async () => {
        const productId = await createTestProduct("payos-recovery-stock", 5);
        const addPendingCheckout = async (label: string, status: "PENDING" | "EXPIRED") => {
            const [result] = await integrationPool.execute<ResultSetHeader>(
                `INSERT INTO pending_checkouts
                    (reservation_token, user_id, cart_json, total_price, discount, shipping_address, status, expires_at)
                 VALUES (UUID(), ?, ?, 10, 0, 'Integration test address', ?, ?)` ,
                [owner.id, "[]", status, status === "PENDING" ? new Date(Date.now() + 60000) : new Date(Date.now() - 60000)],
            );
            const pendingCheckoutId = Number(result.insertId);
            await integrationPool.execute(
                "INSERT INTO inventory_reservations (pending_checkout_id, product_id, quantity) VALUES (?, ?, ?)",
                [pendingCheckoutId, productId, label === "paid" ? 2 : 3],
            );
            return pendingCheckoutId;
        };
        const ownExpiredCheckoutId = await addPendingCheckout("paid", "EXPIRED");
        await addPendingCheckout("other", "PENDING");
        const repository = new CheckoutReservationRepository();
        const tx = { query: async (sql: string, values: unknown[] = []) => {
            const [rows] = await integrationPool.execute(sql, values);
            return rows;
        } };

        await expect(repository.getAvailableQuantitiesForPaidCheckout(tx as never, ownExpiredCheckoutId, [productId]))
            .resolves.toEqual([{ productId, availableQuantity: 2 }]);
    });
});
