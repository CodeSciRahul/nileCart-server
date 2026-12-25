import crypto from "crypto";
import { appConfig } from "../config/index.js";
import { sendError } from "../utils/response.js";

const safeCompare = (a, b) => {
  if (!a || !b) return false;

  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));

  if (bufA.length !== bufB.length) {
    return false;
  }

  return crypto.timingSafeEqual(bufA, bufB);
};

/**
 * Validates incoming Tookan webhook requests using `tookan_shared_secret`.
 * Tookan passes the shared secret inside the webhook JSON payload (or header fallback).
 */
export const verifyTookanWebhook = (req, res, next) => {
  const secret = appConfig.tookan?.webhookSecret;

  if (!secret) {
    console.error("[webhook] TOOKAN_WEBHOOK_SECRET is not configured");
    return sendError(res, "Tookan webhook verification is not configured", 503);
  }

  const receivedSecret =
    req.body?.tookan_shared_secret ||
    req.headers["x-tookan-secret"] ||
    req.headers["x-tookan-signature"];

  if (!receivedSecret || !safeCompare(receivedSecret, secret)) {
    console.warn("[webhook] Rejected Tookan webhook — invalid shared secret");
    return sendError(res, "Unauthorized webhook", 401);
  }

  next();
};
