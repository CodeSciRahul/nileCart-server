import { serviceHandler } from "../utils/helpers/controllerHelpers.js";
import * as TookanService from "../services/tookan.service.js";
import * as TookanVendor from "../vendor/tookan.vendor.js";
import * as ShipmentRepository from "../repositories/shipment.repository.js";
import { createError } from "../utils/AppError.js";

export const handleTookanWebhook = serviceHandler((req) =>
  TookanService.handleTookanWebhook(req.body)
);

export const listAdminShipments = serviceHandler(async (req) => {
  const pageNum = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limitNum = Math.min(50, parseInt(req.query.limit, 10) || 20);
  const skip = (pageNum - 1) * limitNum;

  const filter = {};
  if (req.query.status) filter.status = req.query.status;
  if (req.query.syncState) filter["tookan.syncState"] = req.query.syncState;
  if (req.query.type) filter.type = req.query.type;

  const [shipments, total] = await Promise.all([
    ShipmentRepository.find(filter)
      .populate("order", "orderNumber total paymentMethod paymentStatus orderStatus")
      .populate("seller", "storeName storeSlug")
      .sort("-createdAt")
      .skip(skip)
      .limit(limitNum),
    ShipmentRepository.countDocuments(filter),
  ]);

  return {
    shipments,
    pagination: {
      page: pageNum,
      limit: limitNum,
      total,
      pages: Math.ceil(total / limitNum),
    },
  };
});

export const retryShipmentDispatch = serviceHandler(async (req) => {
  const result = await TookanService.dispatchShipmentToTookan(req.params.id, {
    teamId: req.body?.teamId,
    fleetId: req.body?.fleetId,
    scheduledPickupAt: req.body?.scheduledPickupAt,
    scheduledDeliveryAt: req.body?.scheduledDeliveryAt,
  });
  return result;
});

export const assignShipmentAgent = serviceHandler(async (req) => {
  const shipment = await ShipmentRepository.findById(req.params.id);
  if (!shipment) throw createError("Shipment not found", 404);
  const updated = await TookanService.assignAgentToShipment(shipment, {
    fleetId: req.body.fleetId,
    teamId: req.body.teamId,
  });
  return { shipment: updated };
});

export const reAutoAssignShipment = serviceHandler(async (req) => {
  const shipment = await ShipmentRepository.findById(req.params.id);
  if (!shipment) throw createError("Shipment not found", 404);
  const updated = await TookanService.reAutoAssignShipment(shipment);
  return { shipment: updated };
});

export const cancelShipmentTask = serviceHandler(async (req) => {
  const shipment = await ShipmentRepository.findById(req.params.id);
  if (!shipment) throw createError("Shipment not found", 404);
  const result = await TookanService.cancelTookanTasksForShipment(shipment);
  return { shipment, result };
});

export const getTookanTeams = serviceHandler(async () => {
  const res = await TookanVendor.viewTeams();
  return { teams: res?.data || [] };
});

export const getTookanAgents = serviceHandler(async (req) => {
  const res = await TookanVendor.getAllFleets(req.query || {});
  return { agents: res?.data || [] };
});
