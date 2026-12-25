import crypto from "crypto";
import * as OrderRepository from "../../repositories/order.repository.js";
import * as ProductRepository from "../../repositories/product.repository.js";
import * as ShipmentRepository from "../../repositories/shipment.repository.js";
import * as PaymentWebhookEventRepository from "../../repositories/paymentWebhookEvent.repository.js";
import { findVariant } from "./productHelpers.js";
import { restoreCouponOnCancel } from "./couponHelpers.js";
import { appConfig } from '../../config/index.js';
import * as OrderEmail from "../../services/orderEmail.service.js";
import * as PaymentEmail from "../../services/paymentEmail.service.js";

const SUCCESS_STATUSES = new Set(["successful", "succeeded", "success"]);
const FAILED_STATUSES = new Set(["failed", "cancelled", "canceled"]);
const VERIFICATION_SOURCES = new Set(["redirect", "webhook", "manual", "system"]);

export const restoreOrderStock = async (order) => {
  for (const item of order.items) {
    const product = await ProductRepository.findById(item.product);
    if (!product) continue;

    const variant = findVariant(product, item.variantSku);
    if (variant) {
      variant.stock += item.quantity;
    }

    await product.save();
  }
};

export const amountsMatch = (expected, received, currency) => {
  const expectedNum = Number(expected);
  const receivedNum = Number(received);

  if (!Number.isFinite(expectedNum) || !Number.isFinite(receivedNum)) {
    return false;
  }

  const zeroDecimalCurrencies = new Set(["UGX", "RWF", "JPY", "KRW"]);
  if (zeroDecimalCurrencies.has(String(currency || appConfig.payment.currency).toUpperCase())) {
    return Math.round(expectedNum) === Math.round(receivedNum);
  }

  return Math.abs(expectedNum - receivedNum) < 0.01;
};

const normalizeVerificationPayload = (verification) => {
  const data = verification?.data ?? verification ?? {};

  return {
    transactionId: data.id != null ? String(data.id) : undefined,
    txRef: data.tx_ref || data.reference,
    flwRef: data.flw_ref || data.flw_ref_id,
    status: String(data.status || "").toLowerCase(),
    amount: data.amount ?? data.charged_amount,
    currency: data.currency || appConfig.payment.currency,
    channel: data.payment_type || data.payment_method?.type,
    processorResponse: data.processor_response,
    customerEmail: data.customer?.email,
  };
};

export const isPaymentSuccessful = (status) => SUCCESS_STATUSES.has(String(status).toLowerCase());

export const isPaymentFailed = (status) => FAILED_STATUSES.has(String(status).toLowerCase());

/**
 * Apply a verified Flutterwave transaction to an order.
 * Idempotent — safe to call from redirect handler and webhooks.
 */
export const applyPaymentVerification = async (order, verification, source = "redirect") => {
  if (!order) {
    throw Object.assign(new Error("Order not found for payment verification"), {
      statusCode: 404,
    });
  }

  if (order.paymentStatus === "paid") {
    return { order, alreadyPaid: true };
  }

  const normalized = normalizeVerificationPayload(verification);

  if (!normalized.txRef || normalized.txRef !== order.flutterwave?.txRef) {
    await PaymentEmail.notifyPaymentMismatch({
      order,
      txRef: normalized.txRef || order.flutterwave?.txRef,
      mismatchType: "tx_ref",
      source,
      details: `Gateway tx_ref (${normalized.txRef || "missing"}) does not match order tx_ref (${order.flutterwave?.txRef || "missing"}).`,
    });
    throw Object.assign(new Error("Payment reference does not match this order"), {
      statusCode: 400,
    });
  }

  if (!amountsMatch(order.total, normalized.amount, normalized.currency)) {
    await PaymentEmail.notifyPaymentMismatch({
      order,
      txRef: normalized.txRef,
      expectedAmount: order.total,
      receivedAmount: normalized.amount,
      mismatchType: "amount",
      source,
      details: `Expected ${order.total} ${normalized.currency || ""} but gateway reported ${normalized.amount}.`,
    });
    throw Object.assign(
      new Error("Payment amount does not match order total. Contact support."),
      { statusCode: 400 }
    );
  }

  if (isPaymentSuccessful(normalized.status)) {
    order.paymentStatus = "paid";
    order.orderStatus = "confirmed";
    order.flutterwave = {
      ...order.flutterwave?.toObject?.() ?? order.flutterwave ?? {},
      txRef: normalized.txRef,
      transactionId: normalized.transactionId,
      flwRef: normalized.flwRef,
      channel: normalized.channel,
      currency: normalized.currency,
      paidAt: new Date(),
      verifiedAt: new Date(),
      lastVerificationSource: source,
    };
    order.statusHistory.push({
      status: "confirmed",
      note: `Payment confirmed via ${source}`,
    });

    await order.save();

    await ShipmentRepository.Shipment.updateMany(
      { order: order._id, type: "forward", status: "pending" },
      {
        $set: { status: "confirmed" },
        $push: {
          statusHistory: {
            status: "confirmed",
            note: `Payment confirmed via ${source}`,
            source: "system",
            at: new Date(),
          },
        },
      }
    );

    await PaymentEmail.notifyPaymentSuccessful(order);
    await OrderEmail.notifyOrderStatusChanged(order, {
      status: "confirmed",
      note: `Payment confirmed via ${source}`,
      previousStatus: "placed",
    });

    return { order, alreadyPaid: false, paid: true };
  }

  if (isPaymentFailed(normalized.status)) {
    await failPaymentAndCancelOrder(order, `Payment ${normalized.status}`, source);
    return { order, paid: false, failed: true };
  }

  throw Object.assign(
    new Error(`Payment is still processing (status: ${normalized.status || "unknown"})`),
    { statusCode: 409 }
  );
};

export const failPaymentAndCancelOrder = async (order, reason, source = "system") => {
  if (order.paymentStatus === "paid") {
    return order;
  }

  const wasAlreadyCancelled = order.orderStatus === "cancelled";

  if (!wasAlreadyCancelled) {
    await restoreOrderStock(order);
    await restoreCouponOnCancel(order);

    order.paymentStatus = "failed";
    order.orderStatus = "cancelled";
    order.cancelledAt = new Date();
    order.cancelReason = reason;
    order.statusHistory.push({
      status: "cancelled",
      note: `${reason} (${source})`,
    });
  } else {
    order.paymentStatus = "failed";
  }

  if (order.flutterwave && VERIFICATION_SOURCES.has(source)) {
    order.flutterwave.lastVerificationSource = source;
    order.flutterwave.verifiedAt = new Date();
  }

  await order.save();

  if (!wasAlreadyCancelled) {
    await ShipmentRepository.Shipment.updateMany(
      { order: order._id, type: "forward", status: { $in: ["pending", "confirmed"] } },
      {
        $set: {
          status: "cancelled",
          cancelledAt: new Date(),
          cancelReason: reason,
        },
        $push: {
          statusHistory: {
            status: "cancelled",
            note: `${reason} (${source})`,
            source: "system",
            at: new Date(),
          },
        },
      }
    );

    // Payment-specific F3/F4 (receipt/fail + seller stop-ship) instead of generic G1/G2
    await PaymentEmail.notifyPaymentFailed(order, {
      reason: reason || order.cancelReason,
      orderCancelled: true,
      allowRetry: false,
    });
  }

  return order;
};

export const recordWebhookEvent = async ({
  eventId,
  eventType,
  txRef,
  transactionId,
  payload,
}) => {
  const dedupeKey =
    eventId ||
    transactionId ||
    txRef ||
    crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex");

  try {
    await PaymentWebhookEventRepository.create({
      eventKey: dedupeKey,
      eventType,
      txRef,
      transactionId,
      payload,
    });
    return { duplicate: false };
  } catch (err) {
    if (err.code === 11000) {
      return { duplicate: true };
    }
    throw err;
  }
};

export const findOrderByPaymentReference = async (txRef) => {
  if (!txRef) return null;
  return OrderRepository.findByTxRef(txRef);
};
