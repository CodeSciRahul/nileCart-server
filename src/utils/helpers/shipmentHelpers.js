import * as ProductRepository from "../../repositories/product.repository.js";
import { findVariant } from "./productHelpers.js";

export const TERMINAL_SHIPMENT_STATUSES = new Set([
  "delivered",
  "returned",
  "cancelled",
]);

export const PRE_PICKUP_STATUSES = new Set([
  "pending",
  "confirmed",
  "packed",
  "awaiting_assignment",
  "rider_assigned",
  "rider_accepted",
  "heading_to_pickup",
  "arrived_at_pickup",
  "pickup_failed",
]);

export const ACTIVE_TOOKAN_SYNC_STATUSES = new Set([
  "packed",
  "awaiting_assignment",
  "rider_assigned",
  "rider_accepted",
  "heading_to_pickup",
  "arrived_at_pickup",
  "picked_up",
  "out_for_delivery",
  "arrived_at_customer",
  "pickup_failed",
  "delivery_failed",
  "rto_initiated",
]);

/**
 * Monotone rank used to reject stale/out-of-order Tookan webhooks.
 * Special cases (Decline -> awaiting_assignment, Failed, Cancel) are handled explicitly.
 */
export const SHIPMENT_STATUS_RANK = {
  pending: 0,
  confirmed: 1,
  packed: 2,
  awaiting_assignment: 3,
  rider_assigned: 4,
  rider_accepted: 5,
  heading_to_pickup: 6,
  arrived_at_pickup: 7,
  pickup_failed: 7,
  picked_up: 8,
  out_for_delivery: 9,
  arrived_at_customer: 10,
  delivery_failed: 10,
  rto_initiated: 11,
  delivered: 12,
  returned: 12,
  cancelled: 12,
};

export const ALLOWED_SHIPMENT_TRANSITIONS = {
  pending: new Set(["confirmed", "cancelled"]),
  confirmed: new Set(["packed", "cancelled"]),
  packed: new Set([
    "awaiting_assignment",
    "rider_assigned",
    "rider_accepted",
    "heading_to_pickup",
    "cancelled",
  ]),
  awaiting_assignment: new Set([
    "rider_assigned",
    "rider_accepted",
    "heading_to_pickup",
    "cancelled",
  ]),
  rider_assigned: new Set([
    "awaiting_assignment",
    "rider_accepted",
    "heading_to_pickup",
    "arrived_at_pickup",
    "picked_up",
    "cancelled",
  ]),
  rider_accepted: new Set([
    "awaiting_assignment",
    "rider_assigned",
    "heading_to_pickup",
    "arrived_at_pickup",
    "picked_up",
    "cancelled",
  ]),
  heading_to_pickup: new Set([
    "awaiting_assignment",
    "rider_assigned",
    "arrived_at_pickup",
    "picked_up",
    "pickup_failed",
    "cancelled",
  ]),
  arrived_at_pickup: new Set([
    "picked_up",
    "pickup_failed",
    "cancelled",
  ]),
  pickup_failed: new Set([
    "awaiting_assignment",
    "rider_assigned",
    "heading_to_pickup",
    "arrived_at_pickup",
    "picked_up",
    "cancelled",
  ]),
  picked_up: new Set([
    "out_for_delivery",
    "arrived_at_customer",
    "delivered",
    "delivery_failed",
    "rto_initiated",
  ]),
  out_for_delivery: new Set([
    "arrived_at_customer",
    "delivered",
    "delivery_failed",
    "rto_initiated",
  ]),
  arrived_at_customer: new Set([
    "delivered",
    "delivery_failed",
    "rto_initiated",
  ]),
  delivery_failed: new Set([
    "awaiting_assignment",
    "rider_assigned",
    "out_for_delivery",
    "arrived_at_customer",
    "delivered",
    "rto_initiated",
    "returned",
  ]),
  rto_initiated: new Set(["returned"]),
  delivered: new Set([]),
  returned: new Set([]),
  cancelled: new Set([]),
};

export const canTransitionShipmentStatus = (fromStatus, toStatus) => {
  if (!fromStatus || fromStatus === toStatus) return true;
  const allowed = ALLOWED_SHIPMENT_TRANSITIONS[fromStatus];
  return Boolean(allowed && allowed.has(toStatus));
};

export const isPrePickupStatus = (status) => PRE_PICKUP_STATUSES.has(status);

export const deriveParentOrderStatus = (forwardShipments = [], currentStatus = "placed") => {
  if (!forwardShipments.length) return currentStatus;

  const statuses = forwardShipments.map((s) => s.status);
  const total = statuses.length;

  if (statuses.every((s) => s === "cancelled")) return "cancelled";
  if (statuses.every((s) => s === "returned")) return "returned";

  const nonCancelled = statuses.filter((s) => s !== "cancelled");
  const deliveredCount = nonCancelled.filter((s) => s === "delivered").length;

  if (deliveredCount > 0) {
    if (deliveredCount === total) return "delivered";
    return "partially_delivered";
  }

  if (nonCancelled.some((s) => s === "rto_initiated" || s === "returned")) {
    return nonCancelled.every((s) => s === "returned") ? "returned" : "delivery_failed";
  }

  if (nonCancelled.some((s) => s === "out_for_delivery" || s === "arrived_at_customer")) {
    return "out_for_delivery";
  }

  if (nonCancelled.some((s) => s === "delivery_failed")) {
    return "delivery_failed";
  }

  const pickedUpCount = nonCancelled.filter((s) => s === "picked_up").length;
  if (pickedUpCount > 0) {
    return pickedUpCount === nonCancelled.length ? "shipped" : "partially_shipped";
  }

  if (
    nonCancelled.some((s) =>
      [
        "packed",
        "awaiting_assignment",
        "rider_assigned",
        "rider_accepted",
        "heading_to_pickup",
        "arrived_at_pickup",
        "pickup_failed",
      ].includes(s)
    )
  ) {
    return "packed";
  }

  if (nonCancelled.some((s) => s === "confirmed")) {
    return "confirmed";
  }

  return "placed";
};

/**
 * Restore inventory for a single shipment's items (used on seller rejection / partial cancellation).
 */
export const restoreShipmentStock = async (shipment) => {
  for (const item of shipment?.items || []) {
    const product = await ProductRepository.findById(item.product);
    if (!product) continue;

    const variant = findVariant(product, item.variantSku);
    if (variant) {
      variant.stock += item.quantity;
    }

    await product.save();
  }
};

/**
 * Compute pro-rata refund amount for a rejected/cancelled shipment.
 * Includes shippingFee only if all forward shipments in the order end up cancelled.
 */
export const calculateShipmentRefundAmount = (order, targetShipment, allForwardShipments = []) => {
  if (!order || !targetShipment) return 0;

  const remainingRefundable = Math.max(
    0,
    Number(order.total || 0) - Number(order.refundedAmount || 0)
  );
  if (remainingRefundable <= 0) return 0;

  const subtotal = Number(order.subtotal || 0);
  const shipmentSubtotal = Number(targetShipment.itemsSubtotal || 0);
  const discount = Number(order.discount || 0);

  const shareRatio = subtotal > 0 ? shipmentSubtotal / subtotal : 1;
  const proportionalDiscount = discount * shareRatio;
  let refundAmount = Math.max(0, shipmentSubtotal - proportionalDiscount);

  const otherActive = allForwardShipments.filter(
    (s) =>
      String(s._id) !== String(targetShipment._id) &&
      !["cancelled", "returned"].includes(s.status)
  );

  if (otherActive.length === 0) {
    refundAmount += Number(order.shippingFee || 0);
  }

  return Math.min(remainingRefundable, Math.round(refundAmount));
};

export const generateFourDigitOtp = () =>
  String(Math.floor(1000 + Math.random() * 9000));
