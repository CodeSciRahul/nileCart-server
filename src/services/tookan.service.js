import crypto from "crypto";
import { appConfig } from "../config/index.js";
import * as ShipmentRepository from "../repositories/shipment.repository.js";
import * as OrderRepository from "../repositories/order.repository.js";
import * as SellerRepository from "../repositories/seller.repository.js";
import * as ProductRepository from "../repositories/product.repository.js";
import { FREE_SHIPPING_THRESHOLD } from "../utils/helpers/orderHelpers.js";
import * as TookanWebhookEventRepository from "../repositories/tookanWebhookEvent.repository.js";
import * as DeliveryOutboxRepository from "../repositories/deliveryOutbox.repository.js";
import * as TookanVendor from "../vendor/tookan.vendor.js";
import {
  ACTIVE_TOOKAN_SYNC_STATUSES,
  SHIPMENT_STATUS_RANK,
  TERMINAL_SHIPMENT_STATUSES,
  deriveParentOrderStatus,
} from "../utils/helpers/shipmentHelpers.js";
import * as OrderEmail from "./orderEmail.service.js";
import * as CancellationEmail from "./cancellationEmail.service.js";
import * as PayoutService from "./payout.service.js";

const LOCATION_CACHE_TTL_MS = 15_000;
const SERVICEABILITY_CACHE_TTL_MS = 120_000;
const fleetLocationCache = new Map();
const geocodeCache = new Map();
let tookanCoverageCache = null;

const UGANDA_KNOWN_LOCATIONS = {
  kampala: { latitude: 0.3476, longitude: 32.5825, label: "Kampala, Uganda" },
  ntinda: { latitude: 0.3547, longitude: 32.6129, label: "Ntinda, Kampala" },
  nabugabo: { latitude: 0.3136, longitude: 32.5811, label: "Nabugabo, Kampala" },
  kololo: { latitude: 0.3316, longitude: 32.5936, label: "Kololo, Kampala" },
  nakasero: { latitude: 0.3204, longitude: 32.5806, label: "Nakasero, Kampala" },
  bukoto: { latitude: 0.3493, longitude: 32.5983, label: "Bukoto, Kampala" },
  bugolobi: { latitude: 0.3137, longitude: 32.6184, label: "Bugolobi, Kampala" },
  makindye: { latitude: 0.2818, longitude: 32.5844, label: "Makindye, Kampala" },
  kira: { latitude: 0.3976, longitude: 32.6391, label: "Kira, Wakiso" },
  wakiso: { latitude: 0.4044, longitude: 32.4594, label: "Wakiso, Uganda" },
  entebbe: { latitude: 0.0512, longitude: 32.4637, label: "Entebbe, Uganda" },
  mukono: { latitude: 0.3533, longitude: 32.7553, label: "Mukono, Uganda" },
  jinja: { latitude: 0.4244, longitude: 33.2041, label: "Jinja, Uganda" },
  mbarara: { latitude: -0.6072, longitude: 30.6545, label: "Mbarara, Uganda" },
  gulu: { latitude: 2.7724, longitude: 32.2881, label: "Gulu, Uganda" },
  mbale: { latitude: 1.0644, longitude: 34.1794, label: "Mbale, Uganda" },
  uganda: { latitude: 0.3476, longitude: 32.5825, label: "Kampala, Uganda" },
  "256001": { latitude: 0.3136, longitude: 32.5811, label: "Kampala Central (256001)" },
  "256002": { latitude: 0.3547, longitude: 32.6129, label: "Kampala Metro (256002)" },
  "256003": { latitude: 0.3137, longitude: 32.6184, label: "Kampala East (256003)" },
};

const haversineKm = (lat1, lon1, lat2, lon2) => {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
};

export const isPointInPolygon = (latitude, longitude, polygon = []) => {
  if (!Array.isArray(polygon) || polygon.length < 3) return false;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = Number(polygon[i]?.x ?? polygon[i]?.latitude ?? polygon[i]?.lat);
    const yi = Number(polygon[i]?.y ?? polygon[i]?.longitude ?? polygon[i]?.lng);
    const xj = Number(polygon[j]?.x ?? polygon[j]?.latitude ?? polygon[j]?.lat);
    const yj = Number(polygon[j]?.y ?? polygon[j]?.longitude ?? polygon[j]?.lng);
    if (![xi, yi, xj, yj].every(Number.isFinite)) continue;
    const intersect =
      yi > longitude !== yj > longitude &&
      latitude < ((xj - xi) * (longitude - yi)) / (yj - yi || 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
};

const formatEtaRange = (daysMin, daysMax) => {
  const now = new Date();
  const addDays = (d) => {
    const dt = new Date(now);
    dt.setDate(dt.getDate() + d);
    return dt;
  };
  const minDate = addDays(daysMin);
  const maxDate = addDays(daysMax);
  const fmt = (dt) =>
    new Intl.DateTimeFormat("en-UG", {
      weekday: "short",
      day: "numeric",
      month: "short",
      timeZone: "Africa/Kampala",
    }).format(dt);

  const minStr = fmt(minDate);
  const maxStr = fmt(maxDate);
  return {
    minDate: minDate.toISOString(),
    maxDate: maxDate.toISOString(),
    label: minStr === maxStr ? minStr : `${minStr} – ${maxStr}`,
  };
};

/**
 * Format a JS Date into Tookan's local datetime string (`YYYY-MM-DD HH:MM:SS`)
 * adjusted by `timezoneMinutes` (where `local + timezoneMinutes = UTC`, e.g. EAT = -180).
 */
export const formatTookanDatetime = (
  dateInput,
  timezoneMinutes = appConfig.tookan.timezoneMinutes
) => {
  const date = dateInput ? new Date(dateInput) : new Date();
  const offsetMs = Number(timezoneMinutes || 0) * 60 * 1000;
  // local = UTC - timezoneMinutes
  const localDate = new Date(date.getTime() - offsetMs);
  const pad = (n) => String(n).padStart(2, "0");
  return `${localDate.getUTCFullYear()}-${pad(localDate.getUTCMonth() + 1)}-${pad(
    localDate.getUTCDate()
  )} ${pad(localDate.getUTCHours())}:${pad(localDate.getUTCMinutes())}:${pad(
    localDate.getUTCSeconds()
  )}`;
};

const formatAddressString = (addr = {}) =>
  [
    addr.addressLine,
    addr.locality,
    addr.city,
    addr.state,
    addr.pincode,
    addr.country,
  ]
    .filter(Boolean)
    .join(", ");

const buildPickupDescription = (shipment) => {
  const itemSummary = (shipment.items || [])
    .map((i) => `${i.title} x${i.quantity}`)
    .join(", ");
  return `Pickup ${shipment.shipmentNumber}: ${itemSummary}`.slice(0, 500);
};

const buildDeliveryDescription = (shipment, order) => {
  const codNote =
    order?.paymentMethod === "cod"
      ? ` | Collect COD: ${shipment.codAmount} ${appConfig.payment.currency}`
      : " | Prepaid";
  return `Deliver ${shipment.shipmentNumber}${codNote}`.slice(0, 500);
};

const enqueueOutbox = async ({ shipmentId, operation, idempotencyKey, payload }) => {
  try {
    await DeliveryOutboxRepository.create({
      shipment: shipmentId,
      operation,
      idempotencyKey,
      payload,
      status: "pending",
      nextRetryAt: new Date(Date.now() + 60_000),
    });
  } catch (err) {
    if (err?.code !== 11000) {
      console.error("[tookan] Failed to enqueue outbox:", err.message);
    }
  }
};

/**
 * Recompute and persist parent Order.orderStatus from all forward shipments.
 */
export const syncParentOrderFromShipments = async (
  orderId,
  { note, notifyCustomer = true } = {}
) => {
  const order = await OrderRepository.findById(orderId);
  if (!order) return null;

  const forwardShipments = await ShipmentRepository.findByOrder(orderId, {
    type: "forward",
  });
  if (!forwardShipments.length) return order;

  const previousStatus = order.orderStatus;
  const nextStatus = deriveParentOrderStatus(forwardShipments, previousStatus);

  let changed = false;
  if (nextStatus !== previousStatus) {
    order.orderStatus = nextStatus;
    order.statusHistory.push({
      status: nextStatus,
      note: note || `Order status updated to ${nextStatus}`,
    });
    if (nextStatus === "delivered" && !order.deliveredAt) {
      order.deliveredAt = new Date();
    }
    if (nextStatus === "cancelled" && !order.cancelledAt) {
      order.cancelledAt = new Date();
    }
    changed = true;
  }

  // Reconcile COD payment status when all non-cancelled shipments are delivered & collected
  if (order.paymentMethod === "cod" && order.paymentStatus === "pending") {
    const nonCancelled = forwardShipments.filter((s) => s.status !== "cancelled");
    if (
      nonCancelled.length > 0 &&
      nonCancelled.every((s) => s.status === "delivered" && s.codCollected)
    ) {
      order.paymentStatus = "paid";
      changed = true;
    }
  }

  if (changed) {
    await order.save();
    if (
      notifyCustomer &&
      nextStatus !== previousStatus &&
      ["confirmed", "packed", "shipped", "out_for_delivery", "delivered"].includes(
        nextStatus
      )
    ) {
      await OrderEmail.notifyOrderStatusChanged(order, {
        status: nextStatus,
        note,
        previousStatus,
      });
    }
  }

  return order;
};

const hydrateShipmentFromExistingTookanJobs = async (shipment) => {
  const pickupOrderId = `${shipment.shipmentNumber}-PU`;
  const deliveryOrderId = `${shipment.shipmentNumber}-DL`;
  try {
    const existing = await TookanVendor.getJobDetailsByOrderId({
      orderIds: [pickupOrderId, deliveryOrderId],
      includeTaskHistory: 1,
    });
    const jobs = Array.isArray(existing?.data) ? existing.data : [];
    if (!jobs.length) return null;

    const pickupJob = jobs.find((j) => j.order_id === pickupOrderId || j.has_pickup === 1);
    const deliveryJob = jobs.find(
      (j) => j.order_id === deliveryOrderId || j.has_delivery === 1
    );

    if (!pickupJob && !deliveryJob) return null;

    shipment.tookan = {
      ...shipment.tookan?.toObject?.() ?? shipment.tookan ?? {},
      mode: "linked",
      pickupJobId: pickupJob?.job_id,
      deliveryJobId: deliveryJob?.job_id,
      pickupOrderId,
      deliveryOrderId,
      pickupDeliveryRelationship:
        pickupJob?.pickup_delivery_relationship ||
        deliveryJob?.pickup_delivery_relationship ||
        pickupJob?.job_token ||
        deliveryJob?.job_token,
      jobHash: pickupJob?.job_hash,
      deliveryHash: deliveryJob?.job_hash,
      jobToken: pickupJob?.job_token || deliveryJob?.job_token,
      pickupTrackingLink: pickupJob?.tracking_link,
      deliveryTrackingLink: deliveryJob?.tracking_link,
      pickupJobStatus: pickupJob?.job_status,
      deliveryJobStatus: deliveryJob?.job_status,
      fleetId: deliveryJob?.fleet_id ? String(deliveryJob.fleet_id) : undefined,
      fleetName: deliveryJob?.fleet_name,
      syncState: "synced",
      lastSyncedAt: new Date(),
      lastError: undefined,
    };

    if (shipment.status === "packed") {
      shipment.status = deliveryJob?.fleet_id ? "rider_assigned" : "awaiting_assignment";
      shipment.statusHistory.push({
        status: shipment.status,
        note: "Recovered existing Tookan linked tasks",
        source: "tookan_sync",
      });
    }

    await shipment.save();
    return shipment;
  } catch {
    return null;
  }
};

/**
 * Create linked Pickup + Delivery tasks in Tookan for a packed Shipment.
 * Idempotent: safe against double clicks, retries, and concurrent workers.
 */
export const dispatchShipmentToTookan = async (
  shipmentId,
  { scheduledPickupAt, scheduledDeliveryAt, teamId, fleetId } = {}
) => {
  const existing = await ShipmentRepository.findById(shipmentId);
  if (!existing) {
    throw Object.assign(new Error("Shipment not found"), { statusCode: 404 });
  }

  if (existing.tookan?.pickupJobId || existing.tookan?.deliveryJobId) {
    return { shipment: existing, alreadyCreated: true };
  }

  if (!TookanVendor.isTookanConfigured()) {
    return { shipment: existing, skipped: true, reason: "tookan_not_configured" };
  }

  const now = new Date();
  const pickupTime = scheduledPickupAt
    ? new Date(scheduledPickupAt)
    : existing.scheduledPickupAt ||
      new Date(now.getTime() + appConfig.tookan.pickupDelayMinutes * 60_000);
  const deliveryTime = scheduledDeliveryAt
    ? new Date(scheduledDeliveryAt)
    : existing.scheduledDeliveryAt ||
      new Date(pickupTime.getTime() + appConfig.tookan.deliverySlaMinutes * 60_000);

  const idempotencyKey = existing.idempotencyKey || `dispatch:${existing._id}`;

  const locked = await ShipmentRepository.findOneAndUpdate(
    {
      _id: shipmentId,
      "tookan.pickupJobId": { $exists: false },
      "tookan.syncState": { $in: ["idle", "queued", "failed"] },
    },
    {
      $set: {
        idempotencyKey,
        scheduledPickupAt: pickupTime,
        scheduledDeliveryAt: deliveryTime,
        estimatedDeliveryAt: deliveryTime,
        "tookan.syncState": "creating",
      },
    },
    { returnDocument: "after" }
  );

  if (!locked) {
    const latest = await ShipmentRepository.findById(shipmentId);
    return { shipment: latest, alreadyInProgress: true };
  }

  const recovered = await hydrateShipmentFromExistingTookanJobs(locked);
  if (recovered) {
    await syncParentOrderFromShipments(recovered.order, { notifyCustomer: false });
    return { shipment: recovered, recovered: true };
  }

  const order = await OrderRepository.findById(locked.order);

  let effectiveTeamId =
    teamId || locked.tookan?.teamId || appConfig.tookan.defaultTeamId;
  const pickupOrderId = `${locked.shipmentNumber}-PU`;
  const deliveryOrderId = `${locked.shipmentNumber}-DL`;

  let pickupAddrText = formatAddressString(locked.pickupAddress);
  if (!pickupAddrText && locked.seller) {
    const sellerDoc = await SellerRepository.findById(locked.seller).populate(
      "user",
      "name email mobileNumber"
    );
    const liveAddrText = formatAddressString(sellerDoc?.address);
    if (liveAddrText) {
      const coords = sellerDoc.address?.coordinates;
      locked.pickupAddress = {
        storeName: sellerDoc.storeName || locked.pickupAddress?.storeName,
        contactName:
          sellerDoc.user?.name ||
          sellerDoc.storeName ||
          locked.pickupAddress?.contactName,
        mobileNumber:
          sellerDoc.tookan?.pickupPhone ||
          sellerDoc.user?.mobileNumber ||
          locked.pickupAddress?.mobileNumber,
        email: sellerDoc.user?.email || locked.pickupAddress?.email,
        addressLine: sellerDoc.address?.addressLine,
        city: sellerDoc.address?.city,
        state: sellerDoc.address?.state,
        country: sellerDoc.address?.country,
        pincode: sellerDoc.address?.pincode,
        ...(coords?.latitude != null && coords?.longitude != null
          ? {
              coordinates: {
                latitude: coords.latitude,
                longitude: coords.longitude,
              },
            }
          : {}),
      };
      if (!effectiveTeamId && sellerDoc.tookan?.teamId) {
        effectiveTeamId = sellerDoc.tookan.teamId;
        locked.tookan.teamId = sellerDoc.tookan.teamId;
      }
      pickupAddrText = liveAddrText;
    }
  }

  let deliveryAddrText = formatAddressString(locked.deliveryAddress);
  if (!deliveryAddrText && order?.shippingAddress) {
    const shipAddr = order.shippingAddress;
    const orderAddrText = formatAddressString(shipAddr);
    if (orderAddrText) {
      locked.deliveryAddress = {
        ...locked.deliveryAddress,
        fullName: shipAddr.fullName || locked.deliveryAddress?.fullName,
        mobileNumber:
          shipAddr.mobileNumber || locked.deliveryAddress?.mobileNumber,
        addressLine: shipAddr.addressLine,
        locality: shipAddr.locality,
        city: shipAddr.city,
        state: shipAddr.state,
        country: shipAddr.country,
        pincode: shipAddr.pincode,
        ...(shipAddr.coordinates?.latitude != null &&
        shipAddr.coordinates?.longitude != null
          ? {
              coordinates: {
                latitude: shipAddr.coordinates.latitude,
                longitude: shipAddr.coordinates.longitude,
              },
            }
          : {}),
      };
      deliveryAddrText = orderAddrText;
    }
  }

  const tz = appConfig.tookan.timezoneMinutes;

  if (!pickupAddrText) {
    const msg =
      "Seller pickup address is missing. Add your store pickup address in Store Profile before requesting pickup.";
    locked.tookan.syncState = "failed";
    locked.tookan.lastError = msg;
    await locked.save();
    throw Object.assign(new Error(msg), {
      statusCode: 400,
    });
  }

  if (!deliveryAddrText) {
    const msg = "Customer delivery address is missing for this order.";
    locked.tookan.syncState = "failed";
    locked.tookan.lastError = msg;
    await locked.save();
    throw Object.assign(new Error(msg), {
      statusCode: 400,
    });
  }

  const requestPayload = {
    timezone: tz,
    has_pickup: 1,
    has_delivery: 1,
    layout_type: 0,
    geofence: appConfig.tookan.geofenceEnabled ? 1 : 0,
    auto_assignment: fleetId ? 0 : appConfig.tookan.autoAssign ? 1 : 0,
    ...(effectiveTeamId ? { team_id: Number(effectiveTeamId) } : {}),
    ...(fleetId ? { fleet_id: String(fleetId) } : {}),
    tags: "",
    pickups: [
      {
        order_id: pickupOrderId,
        address: pickupAddrText,
        name: locked.pickupAddress?.storeName || locked.pickupAddress?.contactName || "Seller",
        phone: locked.pickupAddress?.mobileNumber || "",
        email: locked.pickupAddress?.email || "",
        ...(locked.pickupAddress?.coordinates?.latitude != null
          ? { latitude: Number(locked.pickupAddress.coordinates.latitude) }
          : {}),
        ...(locked.pickupAddress?.coordinates?.longitude != null
          ? { longitude: Number(locked.pickupAddress.coordinates.longitude) }
          : {}),
        time: formatTookanDatetime(pickupTime, tz),
        job_description: buildPickupDescription(locked),
        template_data: [
          { label: "OrderNumber", data: String(order?.orderNumber || "") },
          { label: "ShipmentNumber", data: String(locked.shipmentNumber) },
          {
            label: "ItemCount",
            data: String(locked.items.reduce((n, i) => n + i.quantity, 0)),
          },
        ],
        ...(appConfig.tookan.otpEnabled && locked.otp?.pickupOtp
          ? { job_validate_otp: Number(locked.otp.pickupOtp) }
          : {}),
      },
    ],
    deliveries: [
      {
        order_id: deliveryOrderId,
        address: deliveryAddrText,
        name: locked.deliveryAddress?.fullName || "Customer",
        phone: locked.deliveryAddress?.mobileNumber || "",
        email: locked.deliveryAddress?.email || "",
        ...(locked.deliveryAddress?.coordinates?.latitude != null
          ? { latitude: Number(locked.deliveryAddress.coordinates.latitude) }
          : {}),
        ...(locked.deliveryAddress?.coordinates?.longitude != null
          ? { longitude: Number(locked.deliveryAddress.coordinates.longitude) }
          : {}),
        time: formatTookanDatetime(deliveryTime, tz),
        job_description: buildDeliveryDescription(locked, order),
        template_data: [
          { label: "OrderNumber", data: String(order?.orderNumber || "") },
          { label: "ShipmentNumber", data: String(locked.shipmentNumber) },
          { label: "PaymentMethod", data: String(order?.paymentMethod || "cod") },
          { label: "CODAmount", data: String(locked.codAmount || 0) },
        ],
        ...(appConfig.tookan.otpEnabled && locked.otp?.deliveryOtp
          ? { job_validate_otp: Number(locked.otp.deliveryOtp) }
          : {}),
      },
    ],
  };

  try {
    const result = await TookanVendor.createMultipleTasks(requestPayload);
    const pickupRes = result?.data?.pickups?.[0];
    const deliveryRes = result?.data?.deliveries?.[0];

    locked.tookan = {
      ...locked.tookan?.toObject?.() ?? locked.tookan ?? {},
      mode: "linked",
      pickupJobId: pickupRes?.job_id,
      deliveryJobId: deliveryRes?.job_id,
      pickupOrderId,
      deliveryOrderId,
      pickupDeliveryRelationship:
        pickupRes?.job_token || deliveryRes?.job_token || undefined,
      jobHash: pickupRes?.job_hash,
      deliveryHash: deliveryRes?.job_hash,
      jobToken: pickupRes?.job_token || deliveryRes?.job_token,
      pickupTrackingLink: pickupRes?.result_tracking_link,
      deliveryTrackingLink: deliveryRes?.result_tracking_link,
      pickupJobStatus: fleetId ? 0 : 6,
      deliveryJobStatus: fleetId ? 0 : 6,
      teamId: effectiveTeamId,
      ...(fleetId ? { fleetId: String(fleetId) } : {}),
      syncState: "synced",
      lastSyncedAt: new Date(),
      lastError: undefined,
    };

    locked.status = fleetId ? "rider_assigned" : "awaiting_assignment";
    locked.statusHistory.push({
      status: locked.status,
      note: `Tookan linked tasks created (pickup=${pickupRes?.job_id}, delivery=${deliveryRes?.job_id})`,
      source: "tookan_sync",
    });

    await locked.save();
    await syncParentOrderFromShipments(locked.order, { notifyCustomer: false });

    return { shipment: locked, created: true };
  } catch (err) {
    locked.tookan.syncState = "failed";
    locked.tookan.lastError = err.message;
    await locked.save();

    if (err.statusCode >= 500 || err.statusCode === 429) {
      await enqueueOutbox({
        shipmentId: locked._id,
        operation: "create_task",
        idempotencyKey: `outbox:create:${locked._id}`,
        payload: {
          scheduledPickupAt: pickupTime,
          scheduledDeliveryAt: deliveryTime,
          teamId: effectiveTeamId,
          fleetId,
        },
      });
    }

    throw err;
  }
};

/**
 * Cancel Tookan jobs associated with a shipment (pre-pickup / ops cancellation).
 */
export const cancelTookanTasksForShipment = async (shipment) => {
  const jobIds = [shipment?.tookan?.pickupJobId, shipment?.tookan?.deliveryJobId].filter(
    Boolean
  );
  if (!jobIds.length || !TookanVendor.isTookanConfigured()) {
    return { skipped: true };
  }

  try {
    await TookanVendor.cancelTask(jobIds);
    shipment.tookan.pickupJobStatus = 9;
    shipment.tookan.deliveryJobStatus = 9;
    shipment.tookan.lastSyncedAt = new Date();
    await shipment.save();
    return { cancelled: true, jobIds };
  } catch (err) {
    await enqueueOutbox({
      shipmentId: shipment._id,
      operation: "cancel_task",
      idempotencyKey: `outbox:cancel:${shipment._id}:${Date.now()}`,
      payload: { jobIds },
    });
    throw err;
  }
};

export const rescheduleTookanShipment = async (
  shipment,
  { scheduledPickupAt, scheduledDeliveryAt }
) => {
  const tz = appConfig.tookan.timezoneMinutes;
  const pickupTime = scheduledPickupAt
    ? new Date(scheduledPickupAt)
    : shipment.scheduledPickupAt || new Date();
  const deliveryTime = scheduledDeliveryAt
    ? new Date(scheduledDeliveryAt)
    : new Date(pickupTime.getTime() + appConfig.tookan.deliverySlaMinutes * 60_000);

  const jobIds = [shipment?.tookan?.pickupJobId, shipment?.tookan?.deliveryJobId].filter(
    Boolean
  );

  if (jobIds.length && TookanVendor.isTookanConfigured()) {
    await TookanVendor.changeJobDate({
      jobIds,
      layoutType: 0,
      startTime: formatTookanDatetime(pickupTime, tz),
      endTime: formatTookanDatetime(deliveryTime, tz),
    });
  }

  shipment.scheduledPickupAt = pickupTime;
  shipment.scheduledDeliveryAt = deliveryTime;
  shipment.estimatedDeliveryAt = deliveryTime;

  if (shipment.status === "delivery_failed" && shipment.tookan?.deliveryJobId) {
    shipment.status = shipment.tookan.fleetId ? "rider_assigned" : "awaiting_assignment";
  }

  shipment.statusHistory.push({
    status: shipment.status,
    note: `Rescheduled delivery to ${deliveryTime.toISOString()}`,
    source: "system",
  });
  await shipment.save();
  await syncParentOrderFromShipments(shipment.order, { notifyCustomer: false });

  return shipment;
};

export const assignAgentToShipment = async (shipment, { fleetId, teamId }) => {
  if (!TookanVendor.isTookanConfigured()) {
    throw Object.assign(new Error("Tookan integration is not configured"), {
      statusCode: 503,
    });
  }

  const effectiveTeamId =
    teamId || shipment.tookan?.teamId || appConfig.tookan.defaultTeamId;
  if (!effectiveTeamId) {
    throw Object.assign(new Error("teamId is required to assign a Tookan agent"), {
      statusCode: 400,
    });
  }

  if (shipment.tookan?.pickupDeliveryRelationship) {
    await TookanVendor.assignFleetToRelatedTasks({
      pickupDeliveryRelationship: shipment.tookan.pickupDeliveryRelationship,
      teamId: effectiveTeamId,
      fleetId,
    });
  } else if (shipment.tookan?.deliveryJobId || shipment.tookan?.pickupJobId) {
    const targetJobId = shipment.tookan.deliveryJobId || shipment.tookan.pickupJobId;
    await TookanVendor.assignTask({
      jobId: targetJobId,
      teamId: effectiveTeamId,
      fleetId,
      jobStatus: "0",
    });
  } else {
    throw Object.assign(new Error("Shipment does not have active Tookan tasks"), {
      statusCode: 400,
    });
  }

  shipment.tookan.teamId = Number(effectiveTeamId);
  if (fleetId != null) {
    shipment.tookan.fleetId = String(fleetId);
    shipment.status = "rider_assigned";
  }
  shipment.tookan.lastSyncedAt = new Date();
  shipment.statusHistory.push({
    status: shipment.status,
    note: fleetId
      ? `Assigned Tookan agent ${fleetId}`
      : `Assigned to Tookan team ${effectiveTeamId}`,
    source: "admin",
  });
  await shipment.save();
  await syncParentOrderFromShipments(shipment.order, { notifyCustomer: false });

  return shipment;
};

export const reAutoAssignShipment = async (shipment) => {
  const jobId = shipment.tookan?.pickupJobId || shipment.tookan?.deliveryJobId;
  if (!jobId) {
    throw Object.assign(new Error("Shipment has no Tookan task to auto-assign"), {
      statusCode: 400,
    });
  }

  await TookanVendor.reAutoAssignTask(jobId);
  shipment.tookan.lastSyncedAt = new Date();
  shipment.statusHistory.push({
    status: shipment.status,
    note: "Triggered Tookan auto-assignment",
    source: "admin",
  });
  await shipment.save();
  return shipment;
};

/**
 * Create a reverse-pickup Shipment + Tookan task for an approved customer return.
 */
export const createReturnShipmentAndTask = async (
  originalShipment,
  { returnReason, items } = {}
) => {
  const existingReturn = await ShipmentRepository.findOne({
    parentShipment: originalShipment._id,
    type: "return",
    status: { $nin: ["cancelled"] },
  });
  if (existingReturn) return existingReturn;

  const returnItems = items?.length ? items : originalShipment.items;
  const itemsSubtotal = returnItems.reduce(
    (sum, i) => sum + Number(i.price || 0) * Number(i.quantity || 1),
    0
  );

  // Swap pickup (Customer) and delivery (Seller) for reverse logistics
  const returnShipment = await ShipmentRepository.create({
    shipmentNumber: `${originalShipment.shipmentNumber}-RET`,
    order: originalShipment.order,
    seller: originalShipment.seller,
    type: "return",
    parentShipment: originalShipment._id,
    items: returnItems,
    itemsSubtotal,
    status: "packed",
    pickupAddress: {
      storeName: originalShipment.deliveryAddress?.fullName,
      contactName: originalShipment.deliveryAddress?.fullName,
      mobileNumber: originalShipment.deliveryAddress?.mobileNumber,
      email: originalShipment.deliveryAddress?.email,
      addressLine: originalShipment.deliveryAddress?.addressLine,
      city: originalShipment.deliveryAddress?.city,
      state: originalShipment.deliveryAddress?.state,
      country: originalShipment.deliveryAddress?.country,
      pincode: originalShipment.deliveryAddress?.pincode,
      coordinates: originalShipment.deliveryAddress?.coordinates,
    },
    deliveryAddress: {
      fullName: originalShipment.pickupAddress?.contactName || originalShipment.pickupAddress?.storeName,
      mobileNumber: originalShipment.pickupAddress?.mobileNumber,
      email: originalShipment.pickupAddress?.email,
      addressLine: originalShipment.pickupAddress?.addressLine,
      city: originalShipment.pickupAddress?.city,
      state: originalShipment.pickupAddress?.state,
      country: originalShipment.pickupAddress?.country,
      pincode: originalShipment.pickupAddress?.pincode,
      coordinates: originalShipment.pickupAddress?.coordinates,
    },
    tookan: {
      mode: "linked",
      teamId: originalShipment.tookan?.teamId,
    },
    returnReason,
    statusHistory: [
      {
        status: "packed",
        note: returnReason || "Return pickup approved",
        source: "admin",
      },
    ],
  });

  if (TookanVendor.isTookanConfigured()) {
    await dispatchShipmentToTookan(returnShipment._id);
  }

  return returnShipment;
};

/**
 * Throttled/cached live driver location lookup for customer tracking screens.
 */
export const getLiveDriverLocationForShipment = async (shipment) => {
  const fleetId = shipment?.tookan?.fleetId;
  if (!fleetId || !TookanVendor.isTookanConfigured()) return null;

  const cached = fleetLocationCache.get(fleetId);
  const now = Date.now();
  if (cached && cached.expiresAt > now) {
    return cached.location;
  }

  try {
    const res = await TookanVendor.getFleetLocation(fleetId);
    const point = Array.isArray(res?.data) ? res.data[0] : res?.data;
    if (!point?.latitude || !point?.longitude) return null;

    const location = {
      latitude: Number(point.latitude),
      longitude: Number(point.longitude),
      updatedAt: new Date().toISOString(),
    };
    fleetLocationCache.set(fleetId, {
      location,
      expiresAt: now + LOCATION_CACHE_TTL_MS,
    });
    return location;
  } catch {
    return cached?.location || null;
  }
};

// ---------------------------------------------------------------------------
// Webhook & Status Mapping
// ---------------------------------------------------------------------------

const extractPodFromTookanPayload = (payload = {}) => {
  const imageUrls = new Set();
  let signatureUrl =
    payload.sign_image && !String(payload.sign_image).endsWith("tookanapp.com")
      ? String(payload.sign_image)
      : undefined;

  if (payload.completed_image) {
    imageUrls.add(String(payload.completed_image));
  }

  for (const field of payload.custom_fields || []) {
    if (field?.data_type === "Image" && field?.fleet_data) {
      const raw = String(field.fleet_data).replace(/^\[|\]$/g, "");
      raw
        .split(",")
        .map((s) => s.trim().replace(/^['"]|['"]$/g, ""))
        .filter((s) => s.startsWith("http"))
        .forEach((url) => imageUrls.add(url));
    }
  }

  for (const entry of payload.task_history || []) {
    if (entry?.type === "signature_image_added" && entry.description) {
      signatureUrl = String(entry.description);
    }
    if (entry?.type === "image_added" && entry.description) {
      imageUrls.add(String(entry.description));
    }
  }

  return {
    signatureUrl,
    imageUrls: [...imageUrls],
  };
};

export const mapTookanStatusToShipmentStatus = ({
  leg,
  jobStatus,
  shipment,
}) => {
  const code = Number(jobStatus);
  const hasPickedUp = Boolean(shipment?.pickedUpAt);

  switch (code) {
    case 6: // Unassigned
    case 8: // Declined
      return "awaiting_assignment";
    case 0: // Assigned
      return hasPickedUp ? "out_for_delivery" : "rider_assigned";
    case 7: // Accepted
      return hasPickedUp ? "out_for_delivery" : "rider_accepted";
    case 1: // Started
      return leg === "delivery" || hasPickedUp
        ? "out_for_delivery"
        : "heading_to_pickup";
    case 4: // Arrived / InProgress
      return leg === "delivery" || hasPickedUp
        ? "arrived_at_customer"
        : "arrived_at_pickup";
    case 2: // Successful
      if (leg === "pickup") return "picked_up";
      return shipment.type === "return" ? "returned" : "delivered";
    case 3: // Failed
      return leg === "delivery" || hasPickedUp
        ? "delivery_failed"
        : "pickup_failed";
    case 9: // Cancel
    case 10: // Deleted
      return "cancelled";
    default:
      return null;
  }
};

const shouldAcceptWebhookTransition = ({ currentStatus, nextStatus, jobStatus }) => {
  if (!nextStatus) return false;
  if (TERMINAL_SHIPMENT_STATUSES.has(currentStatus)) return false;

  const code = Number(jobStatus);
  if (nextStatus === currentStatus && code !== 8) return false;

  // Explicit overrides allowed backwards/sideways: Decline(8)/Unassigned(6), Failed(3), Cancel(9), Deleted(10)
  if ([3, 6, 8, 9, 10].includes(code)) return true;

  // Monotone progress check prevents out-of-order stale webhooks from reverting status
  const currentRank = SHIPMENT_STATUS_RANK[currentStatus] ?? 0;
  const nextRank = SHIPMENT_STATUS_RANK[nextStatus] ?? 0;
  return nextRank > currentRank;
};

export const applyTookanTaskUpdate = async (
  shipment,
  payload,
  source = "tookan_webhook"
) => {
  const jobId = Number(payload.job_id);
  const jobStatus = Number(payload.job_status);
  const isPickupLeg =
    shipment.tookan?.pickupJobId != null &&
    Number(shipment.tookan.pickupJobId) === jobId;
  const leg = isPickupLeg ? "pickup" : "delivery";

  if (leg === "pickup") {
    shipment.tookan.pickupJobStatus = jobStatus;
    if (payload.tracking_link) {
      shipment.tookan.pickupTrackingLink = payload.tracking_link;
    }
  } else {
    shipment.tookan.deliveryJobStatus = jobStatus;
    if (payload.tracking_link) {
      shipment.tookan.deliveryTrackingLink = payload.tracking_link;
    }
  }

  if (payload.fleet_id != null && String(payload.fleet_id) !== "") {
    shipment.tookan.fleetId = String(payload.fleet_id);
  }
  if (payload.fleet_name) {
    shipment.tookan.fleetName = String(payload.fleet_name);
  }
  if (payload.fleet_phone) {
    shipment.tookan.fleetPhone = String(payload.fleet_phone);
  }
  if (source === "tookan_webhook") {
    shipment.tookan.lastWebhookAt = new Date();
  }
  shipment.tookan.lastSyncedAt = new Date();

  const nextStatus = mapTookanStatusToShipmentStatus({
    leg,
    jobStatus,
    shipment,
  });

  const pod = extractPodFromTookanPayload(payload);
  if (pod.signatureUrl) shipment.pod.signatureUrl = pod.signatureUrl;
  if (pod.imageUrls.length) {
    const merged = new Set([...(shipment.pod.imageUrls || []), ...pod.imageUrls]);
    shipment.pod.imageUrls = [...merged];
  }

  if (
    !shouldAcceptWebhookTransition({
      currentStatus: shipment.status,
      nextStatus,
      jobStatus,
    })
  ) {
    await shipment.save();
    return { shipment, applied: false, reason: "stale_or_terminal_ignored" };
  }

  const prevStatus = shipment.status;
  shipment.status = nextStatus;

  if (nextStatus === "picked_up" && !shipment.pickedUpAt) {
    shipment.pickedUpAt = new Date();
  }

  if (nextStatus === "delivered") {
    shipment.deliveredAt = new Date();
    shipment.pod.completedAt = new Date();
    if (shipment.codAmount > 0) {
      shipment.codCollected = true;
    }
  }

  if (nextStatus === "delivery_failed") {
    shipment.attemptCount += 1;
    shipment.failureReason =
      payload.reason ||
      payload.customer_comment ||
      "Customer unavailable / delivery failed";
  }

  if (nextStatus === "pickup_failed") {
    shipment.failureReason =
      payload.reason || "Pickup failed at seller location";
  }

  if (nextStatus === "cancelled" && !shipment.cancelledAt) {
    shipment.cancelledAt = new Date();
    shipment.cancelReason = payload.reason || "Cancelled in Tookan";
  }

  if (prevStatus !== nextStatus || jobStatus === 8) {
    shipment.statusHistory.push({
      status: nextStatus,
      note:
        payload.job_state ||
        `Tookan ${leg} task ${jobId} updated to status ${jobStatus}`,
      source,
    });
  }

  await shipment.save();

  const updatedOrder = await syncParentOrderFromShipments(shipment.order, {
    note: `Shipment ${shipment.shipmentNumber}: ${nextStatus}`,
  });

  if (nextStatus === "delivered" && shipment.type === "forward") {
    try {
      await PayoutService.recordShipmentDeliveredEarning(shipment);
    } catch (ledgerErr) {
      console.error("[tookan] Failed to accrue delivered seller earning:", ledgerErr.message);
    }
  }

  if (nextStatus === "returned" && shipment.type === "return") {
    try {
      const forwardShipments = await ShipmentRepository.findByOrder(shipment.order, {
        seller: shipment.seller,
        type: "forward",
      });
      for (const fwd of forwardShipments) {
        await PayoutService.recordShipmentReturnClawback(
          fwd._id,
          shipment.returnReason || "Returned via Tookan"
        );
      }
    } catch (clawErr) {
      console.error("[tookan] Failed to record return clawback:", clawErr.message);
    }
  }

  if (nextStatus === "delivery_failed" && updatedOrder) {
    await CancellationEmail.notifyCodRefusal(updatedOrder, {
      failureReason: shipment.failureReason,
      attemptNumber: shipment.attemptCount,
      attemptedAt: new Date(),
    });
  }

  return { shipment, applied: true, previousStatus: prevStatus, nextStatus };
};

const computeTookanWebhookEventKey = (payload = {}) => {
  const jobId = payload.job_id ?? "unknown";
  const jobStatus = payload.job_status ?? "unknown";
  const history = Array.isArray(payload.task_history) ? payload.task_history : [];
  const latestHistory = history.length ? history[history.length - 1] : null;

  if (latestHistory?.id) {
    return `tookan:${jobId}:${jobStatus}:hist:${latestHistory.id}`;
  }

  const ts =
    payload.completed_datetime ||
    payload.modified_datetime ||
    payload.creation_datetime ||
    "";
  if (ts) {
    return `tookan:${jobId}:${jobStatus}:ts:${ts}`;
  }

  const digest = crypto
    .createHash("sha256")
    .update(JSON.stringify(payload))
    .digest("hex")
    .slice(0, 16);
  return `tookan:${jobId}:${jobStatus}:hash:${digest}`;
};

export const handleTookanWebhook = async (payload = {}) => {
  const jobId = payload?.job_id != null ? Number(payload.job_id) : undefined;
  const jobStatus =
    payload?.job_status != null ? Number(payload.job_status) : undefined;

  if (!jobId || jobStatus == null || Number.isNaN(jobId)) {
    return {
      __rawResponse: true,
      status: 200,
      body: { received: true, ignored: true, reason: "missing_job_id_or_status" },
    };
  }

  const eventKey = computeTookanWebhookEventKey(payload);
  let webhookRecord;

  try {
    webhookRecord = await TookanWebhookEventRepository.create({
      eventKey,
      jobId,
      jobStatus,
      jobState: payload.job_state,
      orderId: payload.order_id,
      pickupDeliveryRelationship: payload.pickup_delivery_relationship,
      processingStatus: "processed",
      payload,
    });
  } catch (err) {
    if (err?.code === 11000) {
      return {
        __rawResponse: true,
        status: 200,
        body: { received: true, duplicate: true },
      };
    }
    throw err;
  }

  try {
    let shipment = await ShipmentRepository.findByTookanJobId(jobId);
    if (!shipment && payload.pickup_delivery_relationship) {
      shipment = await ShipmentRepository.findByRelationship(
        payload.pickup_delivery_relationship
      );
    }

    if (!shipment) {
      await TookanWebhookEventRepository.findByIdAndUpdate(webhookRecord._id, {
        processingStatus: "ignored",
        errorMessage: `No shipment matched jobId=${jobId}`,
      });
      return {
        __rawResponse: true,
        status: 200,
        body: { received: true, shipmentFound: false },
      };
    }

    const result = await applyTookanTaskUpdate(shipment, payload, "tookan_webhook");
    if (!result.applied) {
      await TookanWebhookEventRepository.findByIdAndUpdate(webhookRecord._id, {
        processingStatus: "ignored",
        errorMessage: result.reason,
      });
    }

    return {
      __rawResponse: true,
      status: 200,
      body: {
        received: true,
        applied: result.applied,
        status: result.nextStatus || shipment.status,
      },
    };
  } catch (err) {
    await TookanWebhookEventRepository.findByIdAndUpdate(webhookRecord._id, {
      processingStatus: "failed",
      errorMessage: err.message,
    });
    console.error("[tookan-webhook] Processing failed:", err.message);
    return {
      __rawResponse: true,
      status: 200,
      body: { received: true, error: err.message },
    };
  }
};

// ---------------------------------------------------------------------------
// Outbox Retry & Periodic Reconciliation Workers
// ---------------------------------------------------------------------------

export const processDeliveryOutbox = async (limit = 20) => {
  if (!TookanVendor.isTookanConfigured()) {
    return { processed: 0, skipped: true };
  }

  let processed = 0;
  let failed = 0;

  for (let i = 0; i < limit; i++) {
    const job = await DeliveryOutboxRepository.findOneAndUpdate(
      {
        status: "pending",
        nextRetryAt: { $lte: new Date() },
      },
      { $set: { status: "processing" } },
      { returnDocument: "after", sort: { nextRetryAt: 1 } }
    );

    if (!job) break;

    try {
      const shipment = await ShipmentRepository.findById(job.shipment);
      if (!shipment) {
        await DeliveryOutboxRepository.findOneAndUpdate(
          { _id: job._id },
          { $set: { status: "completed", completedAt: new Date() } }
        );
        continue;
      }

      if (job.operation === "create_task") {
        await dispatchShipmentToTookan(shipment._id, job.payload || {});
      } else if (job.operation === "cancel_task") {
        await TookanVendor.cancelTask(job.payload?.jobIds || []);
      } else if (job.operation === "re_autoassign") {
        await reAutoAssignShipment(shipment);
      }

      await DeliveryOutboxRepository.findOneAndUpdate(
        { _id: job._id },
        { $set: { status: "completed", completedAt: new Date(), lastError: undefined } }
      );
      processed++;
    } catch (err) {
      const attempts = (job.attempts || 0) + 1;
      const isDead = attempts >= (job.maxAttempts || 5);
      const backoffMs = Math.min(60 * 60_000, Math.pow(2, attempts) * 60_000);

      await DeliveryOutboxRepository.findOneAndUpdate(
        { _id: job._id },
        {
          $set: {
            status: isDead ? "dead_letter" : "pending",
            attempts,
            nextRetryAt: new Date(Date.now() + backoffMs),
            lastError: err.message,
          },
        }
      );
      failed++;
    }
  }

  return { processed, failed };
};

export const reconcileStaleShipments = async () => {
  if (!TookanVendor.isTookanConfigured()) {
    return { scanned: 0, updated: 0, skipped: true };
  }

  const staleThreshold = new Date(
    Date.now() - (appConfig.tookan.reconcileStaleMinutes || 10) * 60_000
  );

  const staleShipments = await ShipmentRepository.find(
    {
      status: { $in: [...ACTIVE_TOOKAN_SYNC_STATUSES] },
      $or: [
        { "tookan.pickupJobId": { $exists: true, $ne: null } },
        { "tookan.deliveryJobId": { $exists: true, $ne: null } },
      ],
      $and: [
        {
          $or: [
            { "tookan.lastSyncedAt": { $lt: staleThreshold } },
            { "tookan.lastSyncedAt": { $exists: false } },
          ],
        },
      ],
    },
    { limit: 50, sort: { "tookan.lastSyncedAt": 1 } }
  );

  if (!staleShipments.length) {
    return { scanned: 0, updated: 0 };
  }

  const jobIds = [
    ...new Set(
      staleShipments
        .flatMap((s) => [s.tookan?.pickupJobId, s.tookan?.deliveryJobId])
        .filter(Boolean)
    ),
  ];

  let updated = 0;

  for (let i = 0; i < jobIds.length; i += 100) {
    const batch = jobIds.slice(i, i + 100);
    const res = await TookanVendor.getJobDetails({
      jobIds: batch,
      includeTaskHistory: 1,
      jobAdditionalInfo: 1,
    });
    const jobs = Array.isArray(res?.data) ? res.data : [];

    for (const job of jobs) {
      const shipment = await ShipmentRepository.findByTookanJobId(job.job_id);
      if (!shipment) continue;
      const applied = await applyTookanTaskUpdate(shipment, job, "tookan_sync");
      if (applied.applied) updated++;
    }
  }

  return { scanned: staleShipments.length, updated };
};

export const clearServiceabilityCache = () => {
  tookanCoverageCache = null;
  geocodeCache.clear();
};

const fetchTookanCoverageSnapshot = async () => {
  if (
    tookanCoverageCache &&
    Date.now() - tookanCoverageCache.fetchedAt < SERVICEABILITY_CACHE_TTL_MS
  ) {
    return tookanCoverageCache;
  }

  const teamsRes = await TookanVendor.viewTeams();
  const teams = Array.isArray(teamsRes?.data) ? teamsRes.data : [];
  const defaultTeam =
    teams.find(
      (t) =>
        appConfig.tookan.defaultTeamId &&
        Number(t.team_id) === Number(appConfig.tookan.defaultTeamId)
    ) || teams[0];

  const userIds = [
    ...new Set(teams.map((t) => t.user_id).filter((id) => id != null).map(String)),
  ];

  const [regionResults, fleetsRes] = await Promise.all([
    Promise.all(
      userIds.map((userId) =>
        TookanVendor.viewRegions({ userId }).catch(() => ({ data: [] }))
      )
    ),
    TookanVendor.getAllFleets({}).catch(() => ({ data: [] })),
  ]);

  const regionsMap = new Map();
  for (const res of regionResults) {
    const list = Array.isArray(res?.data) ? res.data : [];
    for (const r of list) {
      if (r?.region_id != null) {
        regionsMap.set(String(r.region_id), r);
      }
    }
  }

  const fleets = Array.isArray(fleetsRes?.data) ? fleetsRes.data : [];
  const snapshot = {
    fetchedAt: Date.now(),
    teams,
    defaultTeam,
    regions: Array.from(regionsMap.values()),
    fleets,
  };
  tookanCoverageCache = snapshot;
  return snapshot;
};

const geocodeDestinationQuery = async (rawQuery, regions = []) => {
  const clean = String(rawQuery || "").trim();
  if (!clean) return null;

  const lower = clean.toLowerCase();
  for (const [key, coords] of Object.entries(UGANDA_KNOWN_LOCATIONS)) {
    if (lower === key || lower.includes(key)) {
      return { ...coords, source: "uganda_directory" };
    }
  }

  // Match explicit Tookan region name / description
  const matchedByName = regions.find(
    (r) =>
      r.region_name?.toLowerCase() === lower ||
      r.region_description?.toLowerCase() === lower
  );
  if (matchedByName && Array.isArray(matchedByName.region_data) && matchedByName.region_data.length) {
    const pts = matchedByName.region_data;
    const sum = pts.reduce(
      (acc, p) => {
        const x = Number(p.x ?? p.latitude ?? p.lat);
        const y = Number(p.y ?? p.longitude ?? p.lng);
        if (Number.isFinite(x) && Number.isFinite(y)) {
          acc.lat += x;
          acc.lng += y;
          acc.n += 1;
        }
        return acc;
      },
      { lat: 0, lng: 0, n: 0 }
    );
    if (sum.n > 0) {
      return {
        latitude: sum.lat / sum.n,
        longitude: sum.lng / sum.n,
        label: matchedByName.region_name,
        source: "tookan_region",
      };
    }
  }

  if (geocodeCache.has(lower)) {
    return geocodeCache.get(lower);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(
      clean
    )}`;
    const res = await fetch(url, {
      headers: {
        "User-Agent": "NileCart/1.0 DeliveryServiceability",
        Accept: "application/json",
      },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const items = await res.json();
    const first = Array.isArray(items) ? items[0] : null;
    const lat = Number(first?.lat);
    const lon = Number(first?.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;

    const resolved = {
      latitude: lat,
      longitude: lon,
      label: first.display_name?.split(",").slice(0, 2).join(", ") || clean,
      source: "geocoder",
    };
    geocodeCache.set(lower, resolved);
    return resolved;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
};

/**
 * Check real-time delivery serviceability and ETA using Tookan teams,
 * geofence regions (`view_regions`), and active courier fleet locations (`get_all_fleets`).
 */
export const checkDeliveryServiceability = async ({
  query,
  pincode,
  latitude,
  longitude,
  productId,
  sellerId,
} = {}) => {
  const inputQuery = String(query ?? pincode ?? "").trim();
  const latNum = latitude != null && latitude !== "" ? Number(latitude) : NaN;
  const lngNum = longitude != null && longitude !== "" ? Number(longitude) : NaN;
  const hasExplicitCoords = Number.isFinite(latNum) && Number.isFinite(lngNum);

  if (!inputQuery && !hasExplicitCoords) {
    throw Object.assign(
      new Error("Enter a delivery area, city, postal code, or share GPS coordinates"),
      { statusCode: 400 }
    );
  }

  let sellerPickupCoords = null;
  try {
    let resolvedSellerId = sellerId;
    if (!resolvedSellerId && productId) {
      const prod = await ProductRepository.findById(productId);
      resolvedSellerId = prod?.seller;
    }
    if (resolvedSellerId) {
      const seller = await SellerRepository.findById(resolvedSellerId);
      const sCoords = seller?.address?.coordinates;
      if (sCoords?.latitude != null && sCoords?.longitude != null) {
        sellerPickupCoords = {
          latitude: Number(sCoords.latitude),
          longitude: Number(sCoords.longitude),
        };
      }
    }
  } catch {
    /* optional enrichment */
  }

  if (!TookanVendor.isTookanConfigured()) {
    const eta = formatEtaRange(1, 3);
    return {
      serviceable: true,
      source: "standard",
      locationLabel: inputQuery || "Uganda",
      estimatedDeliveryText: `Estimated delivery by ${eta.label}`,
      estimatedWindowLabel: eta.label,
      minDate: eta.minDate,
      maxDate: eta.maxDate,
      deliveryType: "Standard Delivery",
      codAvailable: true,
      freeShippingThreshold: FREE_SHIPPING_THRESHOLD,
      standardShippingFee: 79,
    };
  }

  const coverage = await fetchTookanCoverageSnapshot();
  const regionNames = coverage.regions
    .map((r) => r.region_name)
    .filter(Boolean);

  const resolvedLocation = hasExplicitCoords
    ? {
        latitude: latNum,
        longitude: lngNum,
        label: inputQuery || `${latNum.toFixed(4)}, ${lngNum.toFixed(4)}`,
        source: "coordinates",
      }
    : await geocodeDestinationQuery(inputQuery, coverage.regions);

  if (!resolvedLocation) {
    return {
      serviceable: false,
      unresolved: true,
      source: "tookan",
      locationLabel: inputQuery,
      availableZones: regionNames,
      message:
        "Could not verify that address or postal code. Enter a city or area in Uganda (e.g. Kampala, Ntinda, Entebbe) or use GPS location.",
      codAvailable: false,
      freeShippingThreshold: FREE_SHIPPING_THRESHOLD,
      standardShippingFee: 79,
    };
  }

  const matchedRegion = coverage.regions.find((region) =>
    isPointInPolygon(
      resolvedLocation.latitude,
      resolvedLocation.longitude,
      region.region_data
    )
  );

  if (coverage.regions.length > 0 && !matchedRegion) {
    return {
      serviceable: false,
      source: "tookan",
      locationLabel: resolvedLocation.label,
      coordinates: {
        latitude: resolvedLocation.latitude,
        longitude: resolvedLocation.longitude,
      },
      availableZones: regionNames,
      message: regionNames.length
        ? `Outside active Tookan delivery zone (${resolvedLocation.label}). Active zones: ${regionNames.join(", ")}.`
        : `Delivery is currently unavailable to ${resolvedLocation.label}.`,
      codAvailable: false,
      freeShippingThreshold: FREE_SHIPPING_THRESHOLD,
      standardShippingFee: 79,
    };
  }

  const activeFleets = coverage.fleets.filter((f) => Number(f.is_active) === 1);
  const availableFleets = activeFleets.filter((f) => Number(f.is_available) === 1);

  const nearbyFleets = activeFleets.filter((f) => {
    const fLat = Number(f.latitude);
    const fLng = Number(f.longitude);
    if (!Number.isFinite(fLat) || !Number.isFinite(fLng)) return false;
    return haversineKm(resolvedLocation.latitude, resolvedLocation.longitude, fLat, fLng) <= 30;
  });

  const referenceDistanceKm = sellerPickupCoords
    ? haversineKm(
        sellerPickupCoords.latitude,
        sellerPickupCoords.longitude,
        resolvedLocation.latitude,
        resolvedLocation.longitude
      )
    : nearbyFleets.length > 0
      ? 10
      : 120;

  const isExpress = nearbyFleets.length > 0 || referenceDistanceKm <= 30;
  const eta = isExpress ? formatEtaRange(0, 1) : formatEtaRange(1, 3);

  return {
    serviceable: true,
    source: "tookan",
    locationLabel: resolvedLocation.label,
    coordinates: {
      latitude: resolvedLocation.latitude,
      longitude: resolvedLocation.longitude,
    },
    regionId: matchedRegion?.region_id ?? null,
    regionName: matchedRegion?.region_name || coverage.defaultTeam?.team_name || "Tookan Zone",
    regionDescription: matchedRegion?.region_description || "Uganda",
    teamId: coverage.defaultTeam?.team_id ?? null,
    teamName: coverage.defaultTeam?.team_name ?? null,
    activeRiders: nearbyFleets.length || activeFleets.length,
    availableRiders: availableFleets.length,
    deliveryType: isExpress ? "Express Dispatch" : "Standard Delivery",
    estimatedDeliveryText: `Estimated delivery by ${eta.label}`,
    estimatedWindowLabel: eta.label,
    minDate: eta.minDate,
    maxDate: eta.maxDate,
    codAvailable: true,
    freeShippingThreshold: FREE_SHIPPING_THRESHOLD,
    standardShippingFee: 79,
  };
};
