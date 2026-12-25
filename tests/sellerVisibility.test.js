import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { connectDB } from "../src/config/database.js";
import User from "../src/models/User.js";
import Seller from "../src/models/Seller.js";
import Category from "../src/models/Category.js";
import Product from "../src/models/Product.js";
import Address from "../src/models/Address.js";
import Cart from "../src/models/Cart.js";
import Wishlist from "../src/models/Wishlist.js";
import * as ProductService from "../src/services/product.service.js";
import * as CartService from "../src/services/cart.service.js";
import * as WishlistService from "../src/services/wishlist.service.js";
import { buildOrderFromCart } from "../src/utils/helpers/orderBuilder.js";

const PREFIX = `test_vis_${Date.now()}`;
const ids = {
  users: [],
  sellers: [],
  categories: [],
  products: [],
  addresses: [],
};

test.before(async () => {
  await connectDB();
});

test.after(async () => {
  if (ids.users.length) {
    await Cart.deleteMany({ user: { $in: ids.users } });
    await Wishlist.deleteMany({ user: { $in: ids.users } });
  }
  if (ids.addresses.length) await Address.deleteMany({ _id: { $in: ids.addresses } });
  if (ids.products.length) await Product.deleteMany({ _id: { $in: ids.products } });
  if (ids.categories.length) await Category.deleteMany({ _id: { $in: ids.categories } });
  if (ids.sellers.length) await Seller.deleteMany({ _id: { $in: ids.sellers } });
  if (ids.users.length) await User.deleteMany({ _id: { $in: ids.users } });
  await mongoose.disconnect();
});

test("Deactivated seller products are hidden from storefront and blocked from purchase", async () => {
  const customer = await User.create({
    email: `${PREFIX}_cust@example.com`,
    name: "Shopper",
    role: "customer",
  });
  const sellerUser = await User.create({
    email: `${PREFIX}_seller@example.com`,
    name: "Seller Vis",
    role: "seller",
  });
  ids.users.push(customer._id, sellerUser._id);

  const seller = await Seller.create({
    user: sellerUser._id,
    storeName: `${PREFIX} Store`,
    storeSlug: `${PREFIX}-store`,
    nationalId: `${PREFIX}-NID`,
    approvalStatus: "Approved",
    isActive: true,
    bankDetails: {
      accountHolderName: "Seller",
      accountNumber: "123456",
      ifscCode: "UG001",
    },
  });
  ids.sellers.push(seller._id);

  const category = await Category.create({
    name: `${PREFIX} Cat`,
    slug: `${PREFIX}-cat`,
    department: "men",
  });
  ids.categories.push(category._id);

  const product = await Product.create({
    seller: seller._id,
    title: `${PREFIX} Exclusive Coat`,
    slug: `${PREFIX}-coat`,
    category: category._id,
    isTrending: true,
    variants: [{ sku: `${PREFIX}-SKU`, stock: 5, price: 1200, mrp: 1500 }],
  });
  ids.products.push(product._id);

  const address = await Address.create({
    user: customer._id,
    fullName: "Shopper",
    mobileNumber: "+256772111222",
    pincode: "256001",
    addressLine: "Plot 1",
    city: "Kampala",
    state: "Central",
    country: "Uganda",
  });
  ids.addresses.push(address._id);

  // Active seller: visible and addable to cart/wishlist
  const listBefore = await ProductService.getProducts({ seller: String(seller._id) });
  assert.equal(listBefore.products.length, 1);

  const pdpBefore = await ProductService.getProductBySlug(product.slug);
  assert.equal(pdpBefore.product.slug, product.slug);

  await CartService.addToCart(customer._id, {
    productId: String(product._id),
    variantSku: `${PREFIX}-SKU`,
    quantity: 1,
  });
  await WishlistService.addToWishlist(customer._id, String(product._id));

  // Deactivate seller
  seller.isActive = false;
  await seller.save();

  // Hidden from catalog, trending, PDP, store page, and wishlist
  const listAfter = await ProductService.getProducts({ seller: String(seller._id) });
  assert.equal(listAfter.products.length, 0);

  const allAfter = await ProductService.getProducts({ search: PREFIX });
  assert.equal(
    allAfter.products.some((p) => String(p._id) === String(product._id)),
    false
  );

  const trendingAfter = await ProductService.getTrendingProducts({ limit: 20 });
  assert.equal(
    trendingAfter.products.some((p) => String(p._id) === String(product._id)),
    false
  );

  await assert.rejects(
    async () => ProductService.getProductBySlug(product.slug),
    /Product not found/
  );

  await assert.rejects(
    async () => ProductService.getProductsByStoreSlug(seller.storeSlug, {}),
    /Store not found/
  );

  const wishlistAfter = await WishlistService.getWishlist(customer._id);
  assert.equal(wishlistAfter.products.length, 0);

  // Blocked from adding to cart and checking out existing cart item
  await assert.rejects(
    async () =>
      CartService.addToCart(customer._id, {
        productId: String(product._id),
        variantSku: `${PREFIX}-SKU`,
        quantity: 1,
      }),
    /Product not found/
  );

  const cartAfter = await CartService.getCart(customer._id);
  assert.equal(cartAfter.itemCount, 0);

  await assert.rejects(
    async () =>
      buildOrderFromCart(customer._id, {
        addressId: address._id,
        paymentMethod: "cod",
      }),
    /currently unavailable/
  );
});
