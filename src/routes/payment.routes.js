import { Router } from "express";
import {
  initializeCheckout,
  verifyCheckoutPayment,
  retryCheckout,
  getPaymentConfig,
} from "../controllers/payment.controller.js";
import {
  getUgandaBanks,
  getBankBranches,
} from "../controllers/payout.controller.js";
import { protect } from "../middlewares/auth.middleware.js";

const router = Router();

router.get("/config", getPaymentConfig);

router.use(protect);
router.get("/banks/ug", getUgandaBanks);
router.get("/banks/:bankId/branches", getBankBranches);
router.post("/checkout", initializeCheckout);
router.get("/verify", verifyCheckoutPayment);
router.post("/retry/:orderId", retryCheckout);

export default router;
