import { Router } from "express";
import {
  placeOrder,
  getMyOrders,
  getOrderById,
  getOrderTracking,
  cancelOrder,
  rescheduleCustomerShipment,
  requestOrderReturn,
  getOrderSummary,
  checkDeliveryServiceability,
  getSellerOrders,
  getSellerOrderById,
  updateSellerOrderStatus,
  acceptSellerShipment,
  rejectSellerShipment,
  packSellerShipment,
  rescheduleSellerShipment,
} from "../controllers/order.controller.js";
import { protect, requireApprovedSeller } from "../middlewares/auth.middleware.js";

const router = Router();

router.get("/summary", getOrderSummary);
router.post("/delivery/check", checkDeliveryServiceability);

router.get("/seller", protect, requireApprovedSeller, getSellerOrders);
router.get("/seller/:id", protect, requireApprovedSeller, getSellerOrderById);
router.patch("/seller/:id/status", protect, requireApprovedSeller, updateSellerOrderStatus);
router.patch(
  "/seller/:id/shipments/:shipmentId/accept",
  protect,
  requireApprovedSeller,
  acceptSellerShipment
);
router.patch(
  "/seller/:id/shipments/:shipmentId/reject",
  protect,
  requireApprovedSeller,
  rejectSellerShipment
);
router.patch(
  "/seller/:id/shipments/:shipmentId/pack",
  protect,
  requireApprovedSeller,
  packSellerShipment
);
router.patch(
  "/seller/:id/shipments/:shipmentId/reschedule",
  protect,
  requireApprovedSeller,
  rescheduleSellerShipment
);

router.use(protect);
router.post("/", placeOrder);
router.get("/", getMyOrders);
router.get("/:id", getOrderById);
router.get("/:id/tracking", getOrderTracking);
router.patch("/:id/cancel", cancelOrder);
router.post("/:id/shipments/:shipmentId/reschedule", rescheduleCustomerShipment);
router.post("/:id/returns", requestOrderReturn);

export default router;
