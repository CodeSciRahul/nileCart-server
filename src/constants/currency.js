export const CURRENCY_CONFIG = {
  currency: "UGX",
  currencySymbol: "USh",
  currencyName: "Ugandan Shilling",
  countryCode: "UG",
  locale: "en-UG",
  timezone: "Africa/Kampala",
  fractionDigits: 0,
};

const ZERO_DECIMAL_CURRENCIES = new Set(["UGX", "RWF", "JPY", "KRW"]);

const CURRENCY_SYMBOLS = {
  UGX: "USh",
  NGN: "₦",
  KES: "KSh",
  GHS: "GH₵",
  USD: "$",
  EUR: "€",
  GBP: "£",
  INR: "₹",
};

/**
 * Format monetary values in Ugandan Shillings (`USh 5,000`).
 * Preserves actual foreign gateway transaction currencies when a non-UGX code
 * (such as `NGN`) is explicitly passed for payment reconciliation/receipts.
 *
 * Explicit prefixing is used instead of relying on `Intl.NumberFormat` output
 * directly so Node, browser, and React Native runtimes never diverge between
 * `UGX`, `USh\u00a05,000`, and `USh 5,000`.
 */
export const formatCurrency = (amount, currency = CURRENCY_CONFIG.currency) => {
  const rawCode = String(currency || CURRENCY_CONFIG.currency).trim();
  const normalizedCode = rawCode.toUpperCase();
  const isUgx =
    !rawCode ||
    normalizedCode === "UGX" ||
    rawCode === "USh" ||
    normalizedCode === "USH";

  const value = Number(amount);
  const safeValue = Number.isFinite(value) ? value : 0;
  const sign = safeValue < 0 ? "-" : "";
  const absValue = Math.abs(safeValue);

  if (isUgx) {
    const rounded = Math.round(absValue);
    return `${sign}${CURRENCY_CONFIG.currencySymbol} ${rounded.toLocaleString("en-US")}`;
  }

  const symbol = CURRENCY_SYMBOLS[normalizedCode] || rawCode;
  const zeroDecimal = ZERO_DECIMAL_CURRENCIES.has(normalizedCode);
  const formattedNumber = zeroDecimal
    ? Math.round(absValue).toLocaleString("en-US")
    : absValue.toLocaleString("en-US", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });

  const spacer = symbol.length > 1 ? " " : "";
  return `${sign}${symbol}${spacer}${formattedNumber}`;
};

export const formatNullableCurrency = (
  amount,
  currency = CURRENCY_CONFIG.currency
) => {
  if (amount === undefined || amount === null || amount === "") return "—";
  const value = Number(amount);
  if (!Number.isFinite(value)) return String(amount);
  return formatCurrency(value, currency);
};
