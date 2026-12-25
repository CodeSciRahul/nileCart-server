import test from "node:test";
import assert from "node:assert/strict";
import {
  CURRENCY_CONFIG,
  formatCurrency,
  formatNullableCurrency,
} from "../src/constants/currency.js";
import { OrderItemsTable } from "../src/emails/components/orderItemsTable.js";
import { buildOrderPlacedCustomerEmail } from "../src/emails/templates/order/placedCustomer.js";
import { buildPaymentSuccessCustomerEmail } from "../src/emails/templates/payment/successfulCustomer.js";

test("CURRENCY_CONFIG matches official Uganda UGX/USh specification", () => {
  assert.equal(CURRENCY_CONFIG.currency, "UGX");
  assert.equal(CURRENCY_CONFIG.currencySymbol, "USh");
  assert.equal(CURRENCY_CONFIG.currencyName, "Ugandan Shilling");
  assert.equal(CURRENCY_CONFIG.countryCode, "UG");
  assert.equal(CURRENCY_CONFIG.locale, "en-UG");
  assert.equal(CURRENCY_CONFIG.timezone, "Africa/Kampala");
  assert.equal(CURRENCY_CONFIG.fractionDigits, 0);
});

test("formatCurrency formats representative Ugandan Shilling amounts consistently", () => {
  assert.equal(formatCurrency(0), "USh 0");
  assert.equal(formatCurrency(1000), "USh 1,000");
  assert.equal(formatCurrency(5000), "USh 5,000");
  assert.equal(formatCurrency(10000), "USh 10,000");
  assert.equal(formatCurrency(50000), "USh 50,000");
  assert.equal(formatCurrency(100000), "USh 100,000");
  assert.equal(formatCurrency(5000, "UGX"), "USh 5,000");
  assert.equal(formatCurrency(5000, "USh"), "USh 5,000");
  assert.equal(formatCurrency(-5000), "-USh 5,000");
  assert.equal(formatCurrency(null), "USh 0");
  assert.equal(formatCurrency(undefined), "USh 0");
  assert.equal(formatCurrency(Number.NaN), "USh 0");
});

test("formatNullableCurrency returns em dash on nullish and USh on numbers", () => {
  assert.equal(formatNullableCurrency(null), "—");
  assert.equal(formatNullableCurrency(undefined), "—");
  assert.equal(formatNullableCurrency(""), "—");
  assert.equal(formatNullableCurrency(50000), "USh 50,000");
});

test("formatCurrency preserves actual foreign transaction currencies without conversion", () => {
  assert.equal(formatCurrency(5000, "NGN"), "₦5,000.00");
  assert.equal(formatCurrency(100, "USD"), "$100.00");
  assert.equal(formatCurrency(1000, "KES"), "KSh 1,000.00");
});

test("order email templates render USh cleanly and do not emit INR or USD", () => {
  const tableHtml = OrderItemsTable({
    items: [{ title: "Linen Shirt", quantity: 2, price: 25000 }],
    currency: CURRENCY_CONFIG.currency,
  });
  assert.match(tableHtml, /USh 50,000/);
  assert.doesNotMatch(tableHtml, /₹/);

  const orderMail = buildOrderPlacedCustomerEmail({
    customerName: "Amina",
    orderNumber: "ORD-1001",
    subtotal: 50000,
    discount: 5000,
    shippingFee: 0,
    total: 45000,
    currency: CURRENCY_CONFIG.currency,
    paymentMethod: "cod",
    items: [{ title: "Linen Shirt", quantity: 2, price: 25000 }],
  });
  assert.match(orderMail.html, /USh 45,000/);
  assert.match(orderMail.text, /USh 45,000/);
  assert.doesNotMatch(orderMail.html, /₹/);

  const foreignReceipt = buildPaymentSuccessCustomerEmail({
    customerName: "Amina",
    orderNumber: "ORD-1002",
    amount: 5000,
    currency: "NGN",
  });
  assert.match(foreignReceipt.html, /₦5,000\.00/);
});
