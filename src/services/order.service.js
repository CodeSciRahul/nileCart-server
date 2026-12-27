import * as OrderRepository from "../repositories/order.repository.js";
import * as ProductRepository from "../repositories/product.repository.js";
import * as ShipmentRepository from "../repositories/shipment.repository.js";
import { FREE_SHIPPING_THRESHOLD } from "../utils/helpers/orderHelpers.js";
import { buildOrderFromCart } from "../utils/helpers/orderBuilder.js";
import { restoreOrderStock } from "../utils/helpers/paymentHelpers.js";
import { restoreCouponOnCancel } from "../utils/helpers/couponHelpers.js";
import {
  calculateShipmentRefundAmount,
  isPrePickupStatus,
  restoreShipmentStock,
} from "../utils/helpers/shipmentHelpers.js";
import * as TookanService from "./tookan.service.js";
import * as FlutterwaveService from "./flutterwave.service.js";
import { isFlutterwaveV3Configured } from "../vendor/flutterwave.vendor.js";
import { createError } from "../utils/AppError.js";
import * as OrderEmail from "./orderEmail.service.js";
import * as CancellationEmail from "./cancellationEmail.service.js";
import * as PayoutService from "./payout.service.js";

const attachShipmentsToOrders = async (orders = [], sellerId = null) => {
  if (!orders.length) return orders;
  const orderIds = orders.map((o) => o._id);
  const filter = { order: { $in: orderIds } };
  if (sellerId) filter.seller = sellerId;

  const shipments = await ShipmentRepository.find(filter)
    .populate("seller", "storeName storeSlug")
    .lean();

  const byOrder = new Map();
  for (const s of shipments) {
    const key = String(s.order);
    if (!byOrder.has(key)) byOrder.set(key, []);
    byOrder.get(key).push(s);
  }

  return orders.map((order) => {
    const plain = order.toObject ? order.toObject() : { ...order };
    plain.shipments = byOrder.get(String(plain._id)) || [];
    return plain;
  });
};

const safeFlutterwaveRefund = async (order, amount) => {
  if (
    order?.paymentMethod !== "card" ||
    order?.paymentStatus !== "paid" ||
    !order?.flutterwave?.transactionId ||
    !isFlutterwaveV3Configured() ||
    amount <= 0
  ) {
    return { attempted: false };
  }

  try {
    const res = await FlutterwaveService.refundTransaction({
      transactionId: order.flutterwave.transactionId,
      amount,
    });
    return { attempted: true, refunded: true, response: res };
  } catch (err) {
    console.error(
      `[refund] Flutterwave refund failed for order=${order.orderNumber}:`,
      err.message
    );
    return { attempted: true, refunded: false, error: err.message };
  }
};

export const placeOrder = async (userId, { addressId, paymentMethod = "cod" }) => {
  if (paymentMethod !== "cod") {
    throw createError(
      "Online payments must be initiated via POST /payments/checkout",
      400
    );
  }

  let order;
  try {
    order = await buildOrderFromCart(userId, {
      addressId,
      paymentMethod: "cod",
    });
  } catch (err) {
    throw createError(err.message, err.statusCode || 500);
  }

  await OrderEmail.notifyOrderPlaced(order);

  const [enrichedOrder] = await attachShipmentsToOrders([order]);
  return { order: enrichedOrder || order, __status: 201 };
};

export const getMyOrders = async (userId, { page = 1, limit = 10, status }) => {
  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(30, parseInt(limit, 10) || 10);
  const skip = (pageNum - 1) * limitNum;

  const filter = { user: userId };
  if (status) filter.orderStatus = status;

  const orders = await OrderRepository.find(filter)
    .sort("-createdAt")
    .skip(skip)
    .limit(limitNum);

  const total = await OrderRepository.countDocuments(filter);
  const enrichedOrders = await attachShipmentsToOrders(orders);

  return {
    orders: enrichedOrders,
    pagination: {
      page: pageNum,
      limit: limitNum,
      total,
      pages: Math.ceil(total / limitNum),
    },
  };
};

export const getOrderById = async (userId, orderId) => {
  const order = await OrderRepository.findOne({
    _id: orderId,
    user: userId,
  }).populate("items.product", "title slug images");

  if (!order) throw createError("Order not found", 404);
  const [enriched] = await attachShipmentsToOrders([order]);
  return { order: enriched || order };
};

export const getOrderTracking = async (userId, orderId) => {
  const order = await OrderRepository.findOne({
    _id: orderId,
    user: userId,
  });

  if (!order) throw createError("Order not found", 404);

  const shipments = await ShipmentRepository.Shipment.find({ order: order._id })
    .select("+otp.deliveryOtp")
    .populate("seller", "storeName storeSlug");

  const trackingShipments = await Promise.all(
    shipments.map(async (shipment) => {
      const isLiveWindow = [
        "out_for_delivery",
        "arrived_at_customer",
      ].includes(shipment.status);

      const driverLocation = isLiveWindow
        ? await TookanService.getLiveDriverLocationForShipment(shipment)
        : null;

      return {
        _id: shipment._id,
        shipmentNumber: shipment.shipmentNumber,
        type: shipment.type,
        status: shipment.status,
        seller: shipment.seller,
        items: shipment.items,
        trackingLink:
          shipment.tookan?.deliveryTrackingLink ||
          shipment.tookan?.pickupTrackingLink ||
          null,
        driver: shipment.tookan?.fleetName
          ? {
              name: shipment.tookan.fleetName,
              phone: isLiveWindow ? shipment.tookan.fleetPhone || null : null,
              location: driverLocation,
            }
          : null,
        deliveryOtp: isLiveWindow ? shipment.otp?.deliveryOtp || null : null,
        estimatedDeliveryAt: shipment.estimatedDeliveryAt || null,
        scheduledDeliveryAt: shipment.scheduledDeliveryAt || null,
        pickedUpAt: shipment.pickedUpAt || null,
        deliveredAt: shipment.deliveredAt || null,
        attemptCount: shipment.attemptCount || 0,
        maxAttempts: shipment.maxAttempts || 3,
        failureReason: shipment.failureReason || null,
        pod:
          shipment.status === "delivered" || shipment.status === "returned"
            ? shipment.pod || null
            : null,
        statusHistory: shipment.statusHistory || [],
      };
    })
  );

  return {
    orderId: order._id,
    orderNumber: order.orderNumber,
    orderStatus: order.orderStatus,
    paymentMethod: order.paymentMethod,
    paymentStatus: order.paymentStatus,
    shipments: trackingShipments,
  };
};

export const cancelOrder = async (userId, orderId, { reason }) => {
  const order = await OrderRepository.findOne({
    _id: orderId,
    user: userId,
  });

  if (!order) throw createError("Order not found", 404);

  if (["cancelled", "returned", "delivered"].includes(order.orderStatus)) {
    throw createError(`Order is already ${order.orderStatus}`, 400);
  }

  const forwardShipments = await ShipmentRepository.findByOrder(order._id, {
    type: "forward",
  });

  const hasPostPickupShipment = forwardShipments.some(
    (s) => s.status !== "cancelled" && !isPrePickupStatus(s.status)
  );

  if (
    hasPostPickupShipment ||
    (!forwardShipments.length && !["placed", "confirmed"].includes(order.orderStatus))
  ) {
    throw createError(
      "Order cannot be cancelled after pickup. Please request a return once delivered or contact support.",
      400
    );
  }

  let refundResult = { attempted: false };
  if (order.paymentMethod === "card" && order.paymentStatus === "paid") {
    const refundable = Math.max(
      0,
      Number(order.total || 0) - Number(order.refundedAmount || 0)
    );
    refundResult = await safeFlutterwaveRefund(order, refundable);
    if (refundResult.attempted && !refundResult.refunded) {
      await CancellationEmail.notifyPaidCancelBlocked(order);
      throw createError(
        "Automatic refund could not be completed. Please contact support to cancel this paid order.",
        502
      );
    }
    if (refundResult.refunded) {
      order.paymentStatus = "refunded";
      order.refundedAmount = Number(order.refundedAmount || 0) + refundable;
      order.refundedAt = new Date();
    }
  }

  for (const shipment of forwardShipments) {
    if (shipment.status === "cancelled") continue;
    await TookanService.cancelTookanTasksForShipment(shipment).catch((err) =>
      console.warn("[cancelOrder] Tookan cancel queued/warn:", err.message)
    );
    shipment.status = "cancelled";
    shipment.cancelledAt = new Date();
    shipment.cancelReason = reason || "Cancelled by customer";
    shipment.statusHistory.push({
      status: "cancelled",
      note: shipment.cancelReason,
      source: "customer",
    });
    await shipment.save();
  }

  await restoreOrderStock(order);

  order.orderStatus = "cancelled";
  order.cancelledAt = new Date();
  order.cancelReason = reason || "Cancelled by customer";
  order.statusHistory.push({
    status: "cancelled",
    note: order.cancelReason,
  });

  if (order.paymentMethod === "card" && order.paymentStatus === "pending") {
    order.paymentStatus = "failed";
  }

  await restoreCouponOnCancel(order);
  await order.save();

  await CancellationEmail.notifyCustomerCancellation(order, {
    reason: order.cancelReason,
  });

  const [enriched] = await attachShipmentsToOrders([order]);
  return { order: enriched || order, refund: refundResult };
};

export const getOrderSummary = async () => ({
  freeShippingThreshold: FREE_SHIPPING_THRESHOLD,
  standardShippingFee: 79,
});

const getSellerProductIds = async (sellerId) => {
  const products = await ProductRepository.findBySeller(sellerId).select("_id");
  return products.map((p) => p._id);
};

const orderContainsSellerProducts = (order, productIds) =>
  order.items.some((item) =>
    productIds.some((id) => String(item.product?._id || item.product) === String(id))
  );

const SELLER_STATUS_FLOW = [
  "confirmed",
  "packed",
  "shipped",
  "out_for_delivery",
  "delivered",
];

const assertSellerShipmentOwnership = async (sellerId, orderId, shipmentId) => {
  const shipment = await ShipmentRepository.findOne({
    _id: shipmentId,
    order: orderId,
    seller: sellerId,
  }).select("+otp.pickupOtp");
  if (!shipment) throw createError("Shipment not found", 404);

  const order = await OrderRepository.findById(orderId);
  if (!order) throw createError("Order not found", 404);

  return { shipment, order };
};

export const acceptSellerShipment = async (
  sellerId,
  orderId,
  shipmentId,
  { note } = {}
) => {
  const { shipment, order } = await assertSellerShipmentOwnership(
    sellerId,
    orderId,
    shipmentId
  );

  if (order.paymentMethod === "card" && order.paymentStatus !== "paid") {
    throw createError("Cannot accept an order with unpaid online payment", 400);
  }

  if (shipment.status !== "pending" && shipment.status !== "confirmed") {
    throw createError(`Shipment cannot be accepted in '${shipment.status}' state`, 400);
  }

  if (shipment.status === "pending") {
    shipment.status = "confirmed";
    shipment.statusHistory.push({
      status: "confirmed",
      note: note || "Accepted by seller",
      source: "seller",
    });
    await shipment.save();
  }

  await TookanService.syncParentOrderFromShipments(order._id, {
    note: note || `Shipment ${shipment.shipmentNumber} accepted by seller`,
  });

  return { shipment };
};

export const rejectSellerShipment = async (
  sellerId,
  orderId,
  shipmentId,
  { reason } = {}
) => {
  const { shipment, order } = await assertSellerShipmentOwnership(
    sellerId,
    orderId,
    shipmentId
  );

  if (shipment.status === "cancelled" || shipment.status === "returned") {
    throw createError(`Shipment is already ${shipment.status}`, 400);
  }

  if (!isPrePickupStatus(shipment.status)) {
    throw createError(
      "Cannot reject shipment after courier pickup. Contact support for RTO.",
      400
    );
  }

  await TookanService.cancelTookanTasksForShipment(shipment).catch((err) =>
    console.warn("[rejectSellerShipment] Tookan cancel queued/warn:", err.message)
  );

  await restoreShipmentStock(shipment);

  const allForwardShipments = await ShipmentRepository.findByOrder(order._id, {
    type: "forward",
  });
  const refundAmount = calculateShipmentRefundAmount(
    order,
    shipment,
    allForwardShipments
  );

  let refundResult = { attempted: false };
  if (order.paymentMethod === "card" && order.paymentStatus === "paid" && refundAmount > 0) {
    refundResult = await safeFlutterwaveRefund(order, refundAmount);
    order.refundedAmount = Number(order.refundedAmount || 0) + refundAmount;
    if (order.refundedAmount >= Number(order.total || 0)) {
      order.paymentStatus = "refunded";
    }
    order.refundedAt = new Date();
    await order.save();
  }

  shipment.status = "cancelled";
  shipment.cancelledAt = new Date();
  shipment.cancelReason = reason || "Rejected by seller";
  shipment.statusHistory.push({
    status: "cancelled",
    note: shipment.cancelReason,
    source: "seller",
  });
  await shipment.save();

  const remainingActive = allForwardShipments.filter(
    (s) => String(s._id) !== String(shipment._id) && s.status !== "cancelled"
  );
  if (remainingActive.length === 0) {
    await restoreCouponOnCancel(order);
  }

  const updatedOrder = await TookanService.syncParentOrderFromShipments(order._id, {
    note: shipment.cancelReason,
    notifyCustomer: false,
  });

  if (updatedOrder) {
    await CancellationEmail.notifyOpsCancellation(updatedOrder, {
      cancelledBy: "seller",
      reason: shipment.cancelReason,
      stockRestored: true,
    });
  }

  return { shipment, order: updatedOrder, refund: refundResult };
};

export const packSellerShipment = async (
  sellerId,
  orderId,
  shipmentId,
  { scheduledPickupAt, scheduledDeliveryAt, teamId, note } = {}
) => {
  const { shipment, order } = await assertSellerShipmentOwnership(
    sellerId,
    orderId,
    shipmentId
  );

  if (order.paymentMethod === "card" && order.paymentStatus !== "paid") {
    throw createError("Cannot pack an order with unpaid online payment", 400);
  }

  if (!["pending", "confirmed", "packed"].includes(shipment.status)) {
    throw createError(`Shipment cannot be packed in '${shipment.status}' state`, 400);
  }

  if (shipment.status !== "packed") {
    shipment.status = "packed";
    shipment.statusHistory.push({
      status: "packed",
      note: note || "Marked packed & ready for pickup by seller",
      source: "seller",
    });
    await shipment.save();
  }

  let dispatchResult = { skipped: true };
  try {
    dispatchResult = await TookanService.dispatchShipmentToTookan(shipment._id, {
      scheduledPickupAt,
      scheduledDeliveryAt,
      teamId,
    });
  } catch (err) {
    console.error("[packSellerShipment] Tookan dispatch deferred:", err.message);
    dispatchResult = { deferred: true, error: err.message };
  }

  const refreshed = await ShipmentRepository.findById(shipment._id).select(
    "+otp.pickupOtp"
  );
  const updatedOrder = await TookanService.syncParentOrderFromShipments(order._id, {
    note: note || `Shipment ${shipment.shipmentNumber} packed`,
  });

  return {
    shipment: refreshed || shipment,
    order: updatedOrder,
    dispatch: dispatchResult,
  };
};

export const rescheduleShipment = async (
  { userId, sellerId, role },
  orderId,
  shipmentId,
  { scheduledPickupAt, scheduledDeliveryAt }
) => {
  const order = await OrderRepository.findById(orderId);
  if (!order) throw createError("Order not found", 404);

  const shipment = await ShipmentRepository.findOne({
    _id: shipmentId,
    order: orderId,
  });
  if (!shipment) throw createError("Shipment not found", 404);

  if (role === "customer" && String(order.user) !== String(userId)) {
    throw createError("Order not found", 404);
  }
  if (role === "seller" && String(shipment.seller) !== String(sellerId)) {
    throw createError("Shipment not found", 404);
  }

  if (["delivered", "cancelled", "returned"].includes(shipment.status)) {
    throw createError(`Cannot reschedule a ${shipment.status} shipment`, 400);
  }

  if (
    shipment.status === "delivery_failed" &&
    shipment.attemptCount >= shipment.maxAttempts
  ) {
    throw createError("Maximum delivery attempts reached. Order is eligible for return.", 400);
  }

  const updated = await TookanService.rescheduleTookanShipment(shipment, {
    scheduledPickupAt,
    scheduledDeliveryAt,
  });

  return { shipment: updated };
};

export const requestOrderReturn = async (
  userId,
  orderId,
  { shipmentId, reason } = {}
) => {
  const order = await OrderRepository.findOne({ _id: orderId, user: userId });
  if (!order) throw createError("Order not found", 404);

  const forwardShipments = await ShipmentRepository.findByOrder(order._id, {
    type: "forward",
  });
  const target = shipmentId
    ? forwardShipments.find((s) => String(s._id) === String(shipmentId))
    : forwardShipments.find((s) => s.status === "delivered");

  if (!target) throw createError("Delivered shipment not found for return", 404);
  if (target.status !== "delivered") {
    throw createError("Only delivered shipments can be returned", 400);
  }

  const existing = await ShipmentRepository.findOne({
    parentShipment: target._id,
    type: "return",
    status: { $nin: ["cancelled"] },
  });
  if (existing) {
    return { returnShipment: existing, alreadyRequested: true };
  }

  const returnShipment = await ShipmentRepository.create({
    shipmentNumber: `${target.shipmentNumber}-RET`,
    order: order._id,
    seller: target.seller,
    type: "return",
    parentShipment: target._id,
    items: target.items,
    itemsSubtotal: target.itemsSubtotal,
    status: "pending",
    pickupAddress: {
      storeName: target.deliveryAddress?.fullName,
      contactName: target.deliveryAddress?.fullName,
      mobileNumber: target.deliveryAddress?.mobileNumber,
      email: target.deliveryAddress?.email,
      addressLine: target.deliveryAddress?.addressLine,
      city: target.deliveryAddress?.city,
      state: target.deliveryAddress?.state,
      country: target.deliveryAddress?.country,
      pincode: target.deliveryAddress?.pincode,
      coordinates: target.deliveryAddress?.coordinates,
    },
    deliveryAddress: {
      fullName: target.pickupAddress?.contactName || target.pickupAddress?.storeName,
      mobileNumber: target.pickupAddress?.mobileNumber,
      email: target.pickupAddress?.email,
      addressLine: target.pickupAddress?.addressLine,
      city: target.pickupAddress?.city,
      state: target.pickupAddress?.state,
      country: target.pickupAddress?.country,
      pincode: target.pickupAddress?.pincode,
      coordinates: target.pickupAddress?.coordinates,
    },
    tookan: {
      mode: "linked",
      teamId: target.tookan?.teamId,
    },
    returnReason: reason || "Customer requested return",
    statusHistory: [
      {
        status: "pending",
        note: reason || "Return requested by customer",
        source: "customer",
      },
    ],
  });

  return { returnShipment, __status: 201 };
};

export const approveReturnShipment = async (shipmentId) => {
  const returnShipment = await ShipmentRepository.findById(shipmentId);
  if (!returnShipment || returnShipment.type !== "return") {
    throw createError("Return shipment not found", 404);
  }
  if (returnShipment.status !== "pending") {
    throw createError(`Return shipment is already ${returnShipment.status}`, 400);
  }

  returnShipment.status = "packed";
  returnShipment.statusHistory.push({
    status: "packed",
    note: "Return approved — scheduling reverse pickup",
    source: "admin",
  });
  await returnShipment.save();

  const dispatch = await TookanService.dispatchShipmentToTookan(
    returnShipment._id
  ).catch((err) => ({ deferred: true, error: err.message }));

  const refreshed = await ShipmentRepository.findById(returnShipment._id);
  return { returnShipment: refreshed || returnShipment, dispatch };
};

export const getSellerOrders = async (sellerId, { page = 1, limit = 10, status }) => {
  const productIds = await getSellerProductIds(sellerId);
  if (!productIds.length) {
    return {
      orders: [],
      pagination: { page: 1, limit: 10, total: 0, pages: 0 },
    };
  }

  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(30, parseInt(limit, 10) || 10);
  const skip = (pageNum - 1) * limitNum;

  const filter = { "items.product": { $in: productIds } };
  if (status) filter.orderStatus = status;

  const orders = await OrderRepository.find(filter)
    .populate("user", "name email")
    .sort("-createdAt")
    .skip(skip)
    .limit(limitNum);

  const total = await OrderRepository.countDocuments(filter);
  const enrichedOrders = await attachShipmentsToOrders(orders, sellerId);

  return {
    orders: enrichedOrders,
    pagination: {
      page: pageNum,
      limit: limitNum,
      total,
      pages: Math.ceil(total / limitNum),
    },
  };
};

export const getSellerOrderById = async (sellerId, orderId) => {
  const productIds = await getSellerProductIds(sellerId);
  const order = await OrderRepository.findById(orderId)
    .populate("user", "name email mobileNumber")
    .populate("items.product", "title slug seller");

  if (!order || !orderContainsSellerProducts(order, productIds)) {
    throw createError("Order not found", 404);
  }

  const shipments = await ShipmentRepository.find({
    order: order._id,
    seller: sellerId,
  })
    .select("+otp.pickupOtp")
    .populate("seller", "storeName storeSlug")
    .lean();

  const plainOrder = order.toObject ? order.toObject() : { ...order };
  plainOrder.shipments = shipments;
  return { order: plainOrder };
};

export const updateSellerOrderStatus = async (sellerId, orderId, { status, note }) => {
  if (!status) throw createError("Status is required");

  if (!SELLER_STATUS_FLOW.includes(status)) {
    throw createError("Invalid status for seller update");
  }

  const productIds = await getSellerProductIds(sellerId);
  const order = await OrderRepository.findById(orderId);

  if (!order || !orderContainsSellerProducts(order, productIds)) {
    throw createError("Order not found", 404);
  }

  if (order.orderStatus === "cancelled" || order.orderStatus === "returned") {
    throw createError("Cannot update a cancelled or returned order");
  }

  if (
    order.paymentMethod === "card" &&
    order.paymentStatus !== "paid" &&
    status !== "cancelled"
  ) {
    throw createError("Cannot fulfill an order with unpaid online payment", 400);
  }

  // Sync seller's forward shipment if present
  const sellerShipment = await ShipmentRepository.findOne({
    order: order._id,
    seller: sellerId,
    type: "forward",
  });

  if (sellerShipment) {
    if (status === "confirmed") {
      await acceptSellerShipment(sellerId, order._id, sellerShipment._id, { note });
      const [refreshed] = await attachShipmentsToOrders(
        [await OrderRepository.findById(order._id)],
        sellerId
      );
      return { order: refreshed };
    }
    if (status === "packed") {
      const res = await packSellerShipment(sellerId, order._id, sellerShipment._id, {
        note,
      });
      const [refreshed] = await attachShipmentsToOrders(
        [res.order || (await OrderRepository.findById(order._id))],
        sellerId
      );
      return { order: refreshed };
    }
    const mapped =
      status === "shipped" ? "picked_up" : status;
    sellerShipment.status = mapped;
    if (mapped === "delivered") sellerShipment.deliveredAt = new Date();
    sellerShipment.statusHistory.push({
      status: mapped,
      note: note || `Status updated to ${status} by seller`,
      source: "seller",
    });
    await sellerShipment.save();
    if (mapped === "delivered" && sellerShipment.type === "forward") {
      await PayoutService.recordShipmentDeliveredEarning(sellerShipment).catch((err) =>
        console.error("[sellerStatus] Ledger accrual warn:", err.message)
      );
    }
    const updatedOrder = await TookanService.syncParentOrderFromShipments(order._id, {
      note: note || `Status updated to ${status} by seller`,
    });
    const [refreshed] = await attachShipmentsToOrders([updatedOrder], sellerId);
    return { order: refreshed };
  }

  const previousStatus = order.orderStatus;
  order.orderStatus = status;
  order.statusHistory.push({
    status,
    note: note || `Status updated to ${status} by seller`,
  });

  if (status === "delivered") {
    order.deliveredAt = new Date();
  }

  await order.save();

  await OrderEmail.notifyOrderStatusChanged(order, {
    status,
    note,
    previousStatus,
  });

  return { order };
};

export const getAdminOrders = async ({ page = 1, limit = 10, status }) => {
  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(50, parseInt(limit, 10) || 10);
  const skip = (pageNum - 1) * limitNum;

  const filter = {};
  if (status) filter.orderStatus = status;

  const orders = await OrderRepository.find(filter)
    .populate("user", "name email")
    .sort("-createdAt")
    .skip(skip)
    .limit(limitNum);

  const total = await OrderRepository.countDocuments(filter);
  const enrichedOrders = await attachShipmentsToOrders(orders);

  return {
    orders: enrichedOrders,
    pagination: {
      page: pageNum,
      limit: limitNum,
      total,
      pages: Math.ceil(total / limitNum),
    },
  };
};

export const getAdminOrderById = async (orderId) => {
  const order = await OrderRepository.findById(orderId)
    .populate("user", "name email mobileNumber")
    .populate("items.product", "title slug seller");

  if (!order) throw createError("Order not found", 404);
  const [enriched] = await attachShipmentsToOrders([order]);
  return { order: enriched || order };
};

export const updateAdminOrderStatus = async (orderId, { status, note }) => {
  if (!status) throw createError("Status is required");

  const order = await OrderRepository.findById(orderId);
  if (!order) throw createError("Order not found", 404);

  const previousStatus = order.orderStatus;
  order.orderStatus = status;
  order.statusHistory.push({
    status,
    note: note || `Status updated to ${status} by admin`,
  });

  if (status === "delivered") {
    order.deliveredAt = new Date();
    const forwardShipments = await ShipmentRepository.findByOrder(order._id, {
      type: "forward",
    });
    for (const shipment of forwardShipments) {
      if (shipment.status !== "delivered" && shipment.status !== "cancelled") {
        shipment.status = "delivered";
        shipment.deliveredAt = new Date();
        if (order.paymentMethod === "cod" && shipment.codAmount > 0) {
          shipment.codCollected = true;
        }
        shipment.statusHistory.push({
          status: "delivered",
          note: note || "Marked delivered by admin",
          source: "admin",
        });
        await shipment.save();
      }
      if (shipment.status === "delivered") {
        await PayoutService.recordShipmentDeliveredEarning(shipment).catch((err) =>
          console.error("[adminDelivered] Ledger accrual warn:", err.message)
        );
      }
    }
  }
  if (status === "cancelled") {
    order.cancelledAt = new Date();
    order.cancelReason = note || order.cancelReason || "Cancelled by admin";

    const forwardShipments = await ShipmentRepository.findByOrder(order._id, {
      type: "forward",
    });
    for (const shipment of forwardShipments) {
      if (shipment.status === "cancelled") continue;
      await TookanService.cancelTookanTasksForShipment(shipment).catch((err) =>
        console.warn("[adminCancel] Tookan cancel queued/warn:", err.message)
      );
      shipment.status = "cancelled";
      shipment.cancelledAt = new Date();
      shipment.cancelReason = order.cancelReason;
      shipment.statusHistory.push({
        status: "cancelled",
        note: order.cancelReason,
        source: "admin",
      });
      await shipment.save();
    }

    if (order.paymentMethod === "card" && order.paymentStatus === "paid") {
      const refundable = Math.max(
        0,
        Number(order.total || 0) - Number(order.refundedAmount || 0)
      );
      const refund = await safeFlutterwaveRefund(order, refundable);
      if (refund.refunded) {
        order.paymentStatus = "refunded";
        order.refundedAmount = Number(order.refundedAmount || 0) + refundable;
        order.refundedAt = new Date();
      }
    }

    await restoreOrderStock(order);
    await restoreCouponOnCancel(order);
  }

  await order.save();

  if (status === "cancelled") {
    await CancellationEmail.notifyOpsCancellation(order, {
      cancelledBy: "admin",
      reason: order.cancelReason,
      stockRestored: true,
    });
  } else {
    await OrderEmail.notifyOrderStatusChanged(order, {
      status,
      note,
      previousStatus,
    });
  }

  const [enriched] = await attachShipmentsToOrders([order]);
  return { order: enriched || order };
};
