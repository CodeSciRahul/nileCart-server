import { Router } from "express";
import { handleFlutterwaveWebhook } from "../controllers/payment.controller.js";
import { handleTookanWebhook } from "../controllers/tookan.controller.js";
import { verifyFlutterwaveWebhook } from "../middlewares/flutterwaveWebhook.middleware.js";
import { verifyTookanWebhook } from "../middlewares/tookanWebhook.middleware.js";

const router = Router();

router.post("/flutterwave", verifyFlutterwaveWebhook, handleFlutterwaveWebhook);
router.post("/tookan", verifyTookanWebhook, handleTookanWebhook);

export default router;
