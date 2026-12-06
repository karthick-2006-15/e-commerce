const Product = require('../models/Product');
const Coupon  = require('../models/Coupon');
const { sanitizeOrderItemImage } = require('./imageStorage');

const VALID_WEIGHTS = new Set([250, 500, 750, 1000]);
const FREE_DELIVERY_THRESHOLD = 999;
const DELIVERY_CHARGE = 79;
const COUPON_MIN_ORDER = 499;

function calculateDeliveryCharge(subtotal) {
  return Number(subtotal) >= FREE_DELIVERY_THRESHOLD ? 0 : DELIVERY_CHARGE;
}

/**
 * Parse weight input (number in grams or string like '250g', '1kg') into grams.
 * @param {number|string|undefined} weight
 * @returns {number}
 */
function parseWeightGrams(weight) {
  if (weight === undefined || weight === null || weight === '') return 250;
  if (typeof weight === 'number') {
    if (!VALID_WEIGHTS.has(weight)) throw new Error(`Invalid weight: ${weight}g`);
    return weight;
  }
  const str = String(weight).trim().toLowerCase();
  let grams;
  if (str.endsWith('kg')) {
    grams = Math.round(parseFloat(str.slice(0, -2)) * 1000);
  } else if (str.endsWith('g')) {
    grams = Math.round(parseFloat(str.slice(0, -1)));
  } else {
    grams = Math.round(parseFloat(str));
  }
  if (!VALID_WEIGHTS.has(grams)) {
    throw new Error(`Invalid weight: ${weight}`);
  }
  return grams;
}

/**
 * Compute unit price from pricePerKg and weight in grams, matching frontend logic.
 * @param {number} pricePerKg
 * @param {number} weightGrams
 * @returns {number}
 */
function getPriceByWeight(pricePerKg, weightGrams) {
  return Math.round((pricePerKg / 1000) * weightGrams);
}

/**
 * Validate items against DB products, check stock, apply optional coupon, and compute totals.
 * @param {Array} items
 * @param {string} [couponCode]
 * @returns {Promise<{validatedItems: Array, subtotal: number, discount: number, couponCode: string|null, deliveryCharge: number, total: number}>}
 */
async function calculateOrderTotals(items, couponCode) {
  if (!Array.isArray(items) || items.length === 0) {
    const err = new Error('No items in order');
    err.statusCode = 400;
    throw err;
  }

  // Validate product IDs upfront and batch-load all Products + optional Coupon in ONE parallel round-trip
  const requestedIds = [];
  for (const item of items) {
    const productId = item.id || item._id;
    if (!productId) {
      const err = new Error('Product ID is required for each item');
      err.statusCode = 400;
      throw err;
    }
    requestedIds.push(String(productId));
  }
  const uniqueIds = [...new Set(requestedIds)];
  const trimmedCode = couponCode && String(couponCode).trim()
    ? String(couponCode).trim().toUpperCase()
    : null;

  const [foundProducts, couponDoc] = await Promise.all([
    Product.find({ _id: { $in: uniqueIds } })
      .select('_id name price pricePerKg stock image active')
      .lean(),
    trimmedCode ? Coupon.findOne({ code: trimmedCode, active: true }).lean() : Promise.resolve(null),
  ]);

  const productById = new Map(foundProducts.map(p => [String(p._id), p]));

  let subtotal = 0;
  const validatedItems = [];

  for (const item of items) {
    const productId = String(item.id || item._id);
    const product = productById.get(productId);
    if (!product) {
      const err = new Error(`Product ${item.name || productId} not found`);
      err.statusCode = 404;
      throw err;
    }

    const qty = Number(item.qty ?? 1);
    if (!Number.isInteger(qty) || qty < 1 || qty > 50) {
      const err = new Error(`Invalid quantity for ${product.name}`);
      err.statusCode = 400;
      throw err;
    }

    if (product.stock !== undefined && product.stock < qty) {
      const err = new Error(`Insufficient stock for ${product.name}`);
      err.statusCode = 400;
      throw err;
    }

    let weightGrams;
    try {
      weightGrams = parseWeightGrams(item.weight);
    } catch (e) {
      e.statusCode = 400;
      throw e;
    }

    const pricePerKg = product.pricePerKg || product.price;
    const unitPrice = getPriceByWeight(pricePerKg, weightGrams);

    subtotal += unitPrice * qty;
    validatedItems.push({
      id:     String(product._id),
      name:   product.name,
      price:  unitPrice,
      qty,
      weight: weightGrams >= 1000 ? `${weightGrams / 1000}kg` : `${weightGrams}g`,
      image:  sanitizeOrderItemImage(product.image),
    });
  }

  let discount = 0;
  let appliedCode = null;
  if (trimmedCode) {
    const coupon = couponDoc;
    if (!coupon) {
      const err = new Error('Invalid or inactive coupon code');
      err.statusCode = 400;
      throw err;
    }
    if (coupon.expiresAt && new Date(coupon.expiresAt).getTime() < Date.now()) {
      const err = new Error('Coupon code has expired');
      err.statusCode = 400;
      throw err;
    }
    if (coupon.uses >= coupon.maxUses) {
      const err = new Error('Coupon usage limit reached');
      err.statusCode = 400;
      throw err;
    }
    const minOrder = typeof coupon.min === 'number' ? coupon.min : COUPON_MIN_ORDER;
    if (minOrder > 0 && subtotal < minOrder) {
      const err = new Error(`Minimum order ₹${minOrder} required for ${trimmedCode}`);
      err.statusCode = 400;
      throw err;
    }
    discount = coupon.type === 'percent'
      ? Math.round((subtotal * coupon.discount) / 100)
      : Math.min(coupon.discount, subtotal);
    appliedCode = trimmedCode;
  }

  // Delivery threshold is evaluated on items subtotal before coupon discounts
  // so applying a coupon never penalizes a ₹999+ order with a delivery fee.
  const deliveryCharge = calculateDeliveryCharge(subtotal);
  const total = Math.max(0, subtotal - discount) + deliveryCharge;

  return {
    validatedItems,
    subtotal,
    discount,
    couponCode: appliedCode,
    deliveryCharge,
    total,
  };
}

module.exports = {
  FREE_DELIVERY_THRESHOLD,
  DELIVERY_CHARGE,
  COUPON_MIN_ORDER,
  calculateDeliveryCharge,
  parseWeightGrams,
  getPriceByWeight,
  calculateOrderTotals,
};
