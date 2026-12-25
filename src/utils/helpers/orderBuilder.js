import * as OrderRepository from "../../repositories/order.repository.js";
import * as CartRepository from "../../repositories/cart.repository.js";
import * as AddressRepository from "../../repositories/address.repository.js";
import * as CouponRepository from "../../repositories/coupon.repository.js";
import * as SellerRepository from "../../repositories/seller.repository.js";
import * as ShipmentRepository from "../../repositories/shipment.repository.js";
import * as UserRepository from "../../repositories/user.repository.js";
import { findVariant, isProductPurchasable } from "./productHelpers.js";
import { getImageUrl } from "./storedImageHelpers.js";
import {
  generateOrderNumber,
  calculateShippingFee,
} from "./orderHelpers.js";
import {
  resolveCouponDiscount,
  recordCouponRedemption,
} from "./couponHelpers.js";
import { generateFourDigitOtp } from "./shipmentHelpers.js";
import * as InventoryEmail from "../../services/inventoryEmail.service.js";

/**
 * Build and persist an order from the user's cart.
 * Decrements stock and clears the cart on success.
 */
export const buildOrderFromCart = async (
  userId,
  { addressId, paymentMethod = "cod", paymentTxRef }
) => {
  const cart = await CartRepository.findByUserPopulated(userId);
  if (!cart?.items?.length) {
    throw Object.assign(new Error("Cart is empty"), { statusCode: 400 });
  }

  const address = await AddressRepository.findOneByIdAndUser(addressId, userId);
  if (!address) {
    throw Object.assign(new Error("Shipping address is required"), { statusCode: 400 });
  }

  const coupon = cart?.coupon ? await CouponRepository.findById(cart.coupon) : null;
  const orderItems = [];
  let subtotal = 0;
  const stockAlerts = [];

  for (const item of cart.items) {
    const product = item.product;
    if (!product?.isActive) continue;
    if (!isProductPurchasable(product)) {
      throw Object.assign(
        new Error(`${product.title} is currently unavailable for purchase`),
        { statusCode: 400 }
      );
    }

    const variant = findVariant(product, item.variantSku);
    if (!variant || variant.stock < item.quantity) {
      throw Object.assign(new Error(`${product.title} is out of stock`), {
        statusCode: 400,
      });
    }

    const lineTotal = variant.price * item.quantity;
    subtotal += lineTotal;

    const sellerId = product.seller?._id || product.seller;

    orderItems.push({
      product: product._id,
      seller: sellerId,
      variantSku: variant?.sku,
      title: product.title,
      size: variant.size,
      color: variant.color,
      image: getImageUrl(variant.images?.[0]) || getImageUrl(product.images?.[0]),
      quantity: item.quantity,
      price: variant.price,
      mrp: variant.mrp,
    });

    const previousStock = variant.stock;
    variant.stock -= item.quantity;
    await product.save();

    stockAlerts.push({ product, variant, previousStock });
  }

  if (!orderItems.length) {
    throw Object.assign(new Error("No valid items in cart"), { statusCode: 400 });
  }

  let discount = 0;
  let couponCode;
  if (coupon) {
    const couponResult = await resolveCouponDiscount(coupon, {
      userId,
      items: cart.items,
    });
    discount = couponResult.discount;
    couponCode = coupon.code;
  }

  const afterDiscount = subtotal - discount;
  const shippingFee = calculateShippingFee(afterDiscount);
  const total = afterDiscount + shippingFee;

  const isOnlinePayment = paymentMethod === "card";

  const order = await OrderRepository.create({
    user: userId,
    orderNumber: generateOrderNumber(),
    items: orderItems,
    shippingAddress: {
      fullName: address.fullName,
      mobileNumber: address.mobileNumber,
      pincode: address.pincode,
      addressLine: address.addressLine,
      locality: address.locality,
      city: address.city,
      state: address.state,
      country: address.country,
      ...(address.coordinates?.latitude != null &&
      address.coordinates?.longitude != null
        ? {
            coordinates: {
              latitude: address.coordinates.latitude,
              longitude: address.coordinates.longitude,
            },
          }
        : {}),
    },
    paymentMethod,
    paymentStatus: "pending",
    orderStatus: isOnlinePayment ? "placed" : "placed",
    subtotal,
    discount,
    shippingFee,
    total,
    couponCode,
    ...(paymentTxRef
      ? {
          flutterwave: {
            txRef: paymentTxRef,
          },
        }
      : {}),
    statusHistory: [
      {
        status: "placed",
        note: isOnlinePayment
          ? "Order created — awaiting online payment"
          : "Order placed successfully",
      },
    ],
  });

  if (coupon && couponCode) {
    await recordCouponRedemption({
      userId,
      coupon,
      orderId: order._id,
      discountAmount: discount,
    });
  }

  // Group items by seller and create one forward Shipment per seller
  const customerUser = await UserRepository.findById(userId, "email name mobileNumber");
  const itemsBySeller = new Map();
  for (const item of orderItems) {
    const sellerKey = String(item.seller);
    if (!itemsBySeller.has(sellerKey)) itemsBySeller.set(sellerKey, []);
    itemsBySeller.get(sellerKey).push(item);
  }

  const sellerIds = [...itemsBySeller.keys()].filter(Boolean);
  const sellers = sellerIds.length
    ? await SellerRepository.find({ _id: { $in: sellerIds } }).populate(
        "user",
        "name email mobileNumber"
      )
    : [];
  const sellerMap = new Map(sellers.map((s) => [String(s._id), s]));

  const sellerEntries = [...itemsBySeller.entries()];
  let allocatedCod = 0;

  const shipmentDocs = sellerEntries.map(([sellerId, sellerItems], idx) => {
    const seller = sellerMap.get(sellerId);
    const itemsSubtotal = sellerItems.reduce(
      (sum, item) => sum + item.price * item.quantity,
      0
    );

    let codAmount = 0;
    if (paymentMethod === "cod") {
      if (idx === sellerEntries.length - 1) {
        codAmount = Math.max(0, total - allocatedCod);
      } else {
        const share = subtotal > 0 ? Math.round((total * itemsSubtotal) / subtotal) : 0;
        codAmount = Math.min(total - allocatedCod, Math.max(0, share));
        allocatedCod += codAmount;
      }
    }

    const sellerCoords = seller?.address?.coordinates;
    const pickupCoords =
      sellerCoords?.latitude != null && sellerCoords?.longitude != null
        ? { latitude: sellerCoords.latitude, longitude: sellerCoords.longitude }
        : undefined;

    const deliveryCoords =
      address.coordinates?.latitude != null && address.coordinates?.longitude != null
        ? { latitude: address.coordinates.latitude, longitude: address.coordinates.longitude }
        : undefined;

    return {
      shipmentNumber: `${order.orderNumber}-S${idx + 1}`,
      order: order._id,
      seller: sellerId,
      type: "forward",
      items: sellerItems.map(({ seller: _s, ...rest }) => rest),
      itemsSubtotal,
      status: "pending",
      pickupAddress: {
        storeName: seller?.storeName,
        contactName: seller?.user?.name || seller?.storeName,
        mobileNumber: seller?.tookan?.pickupPhone || seller?.user?.mobileNumber,
        email: seller?.user?.email,
        addressLine: seller?.address?.addressLine,
        city: seller?.address?.city,
        state: seller?.address?.state,
        country: seller?.address?.country,
        pincode: seller?.address?.pincode,
        ...(pickupCoords ? { coordinates: pickupCoords } : {}),
      },
      deliveryAddress: {
        fullName: address.fullName,
        mobileNumber: address.mobileNumber,
        email: customerUser?.email,
        addressLine: address.addressLine,
        locality: address.locality,
        city: address.city,
        state: address.state,
        country: address.country,
        pincode: address.pincode,
        ...(deliveryCoords ? { coordinates: deliveryCoords } : {}),
      },
      tookan: {
        mode: "linked",
        teamId: seller?.tookan?.teamId,
      },
      otp: {
        pickupOtp: generateFourDigitOtp(),
        deliveryOtp: generateFourDigitOtp(),
      },
      codAmount,
      statusHistory: [
        {
          status: "pending",
          note: isOnlinePayment
            ? "Shipment created — awaiting online payment"
            : "Shipment created — awaiting seller confirmation",
          source: "system",
        },
      ],
    };
  });

  if (shipmentDocs.length) {
    await ShipmentRepository.insertMany(shipmentDocs);
  }

  cart.items = [];
  cart.coupon = undefined;
  await cart.save();

  // Soft-fail inventory alerts after order is persisted
  for (const alert of stockAlerts) {
    await InventoryEmail.notifyStockChange(alert);
  }

  return order;
};
