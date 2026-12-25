import { serviceHandler } from "../utils/helpers/controllerHelpers.js";
import * as OrderService from "../services/order.service.js";
import * as TookanService from "../services/tookan.service.js";

export const placeOrder = serviceHandler(
  (req) =>
    OrderService.placeOrder(req.user._id, {
      addressId: req.body.addressId,
      paymentMethod: req.body.paymentMethod,
    }),
  201
);

export const getMyOrders = serviceHandler((req) =>
  OrderService.getMyOrders(req.user._id, req.query)
);

export const getOrderById = serviceHandler((req) =>
  OrderService.getOrderById(req.user._id, req.params.id)
);

export const getOrderTracking = serviceHandler((req) =>
  OrderService.getOrderTracking(req.user._id, req.params.id)
);

export const cancelOrder = serviceHandler((req) =>
  OrderService.cancelOrder(req.user._id, req.params.id, { reason: req.body.reason })
);

export const rescheduleCustomerShipment = serviceHandler((req) =>
  OrderService.rescheduleShipment(
    { userId: req.user._id, role: "customer" },
    req.params.id,
    req.params.shipmentId,
    req.body
  )
);

export const requestOrderReturn = serviceHandler(
  (req) =>
    OrderService.requestOrderReturn(req.user._id, req.params.id, req.body),
  201
);

export const getOrderSummary = serviceHandler(() => OrderService.getOrderSummary());

export const checkDeliveryServiceability = serviceHandler((req) =>
  TookanService.checkDeliveryServiceability(req.body || req.query || {})
);

export const getSellerOrders = serviceHandler((req) =>
  OrderService.getSellerOrders(req.seller._id, req.query)
);

export const getSellerOrderById = serviceHandler((req) =>
  OrderService.getSellerOrderById(req.seller._id, req.params.id)
);

export const updateSellerOrderStatus = serviceHandler((req) =>
  OrderService.updateSellerOrderStatus(req.seller._id, req.params.id, req.body)
);

export const acceptSellerShipment = serviceHandler((req) =>
  OrderService.acceptSellerShipment(
    req.seller._id,
    req.params.id,
    req.params.shipmentId,
    req.body
  )
);

export const rejectSellerShipment = serviceHandler((req) =>
  OrderService.rejectSellerShipment(
    req.seller._id,
    req.params.id,
    req.params.shipmentId,
    req.body
  )
);

export const packSellerShipment = serviceHandler((req) =>
  OrderService.packSellerShipment(
    req.seller._id,
    req.params.id,
    req.params.shipmentId,
    req.body
  )
);

export const rescheduleSellerShipment = serviceHandler((req) =>
  OrderService.rescheduleShipment(
    { sellerId: req.seller._id, role: "seller" },
    req.params.id,
    req.params.shipmentId,
    req.body
  )
);

export const getAdminOrders = serviceHandler((req) =>
  OrderService.getAdminOrders(req.query)
);

export const getAdminOrderById = serviceHandler((req) =>
  OrderService.getAdminOrderById(req.params.id)
);

export const updateAdminOrderStatus = serviceHandler((req) =>
  OrderService.updateAdminOrderStatus(req.params.id, req.body)
);

export const approveReturnShipment = serviceHandler((req) =>
  OrderService.approveReturnShipment(req.params.shipmentId)
);
