const axios = require('axios');
const Order = require('../models/Order');
const { sendOrderStatusPush } = require('./push');
const { dispatchOrderEmailAsync } = require('./emailService');
const { getCache, setCache } = require('../utils/cache');

const SHIPROCKET_BASE = 'https://apiv2.shiprocket.in/v1/external';
const SERVICEABILITY_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes

let _srToken = null;
let _srTokenExpiry = null;
let _loginInProgress = null;
let _cachedPickupLocation = null;
let _testShiprocketSyncHandler = null;
const _inFlightShiprocketSync = new Map();

/**
 * Dependency-injection override for automated tests so tests NEVER call the real Shiprocket API.
 */
function setShiprocketSyncForTest(fn) {
  _testShiprocketSyncHandler = typeof fn === 'function' ? fn : null;
}

function cleanPhone(phone) {
  return String(phone || '').replace(/\D/g, '').slice(-10);
}

function clearSRToken() {
  _srToken = null;
  _srTokenExpiry = null;
}

/**
 * Obtain and cache Shiprocket API bearer token (23h TTL, deduplicated concurrent logins).
 */
async function getSRToken(forceRefresh = false) {
  if (process.env.NODE_ENV === 'test') {
    throw new Error('Real Shiprocket API authentication is disabled in NODE_ENV=test');
  }
  if (!forceRefresh && _srToken && _srTokenExpiry && Date.now() < _srTokenExpiry) {
    return _srToken;
  }
  if (_loginInProgress) {
    return _loginInProgress;
  }

  const email = process.env.SHIPROCKET_EMAIL;
  const password = process.env.SHIPROCKET_PASSWORD;
  if (!email || !password) {
    throw new Error('SHIPROCKET_EMAIL or SHIPROCKET_PASSWORD is not configured');
  }

  _loginInProgress = axios.post(`${SHIPROCKET_BASE}/auth/login`, { email, password }, { timeout: 5000 })
    .then(res => {
      _srToken = res.data.token;
      _srTokenExpiry = Date.now() + 23 * 60 * 60 * 1000;
      _loginInProgress = null;
      return _srToken;
    })
    .catch(err => {
      _loginInProgress = null;
      clearSRToken();
      const detail = err.response?.data?.message || err.message;
      throw new Error(`Shiprocket auth failed (${err.response?.status || 'ERR'}): ${detail}`);
    });

  return _loginInProgress;
}

/**
 * Resolve configured pickup location name, or query Shiprocket's active primary pickup location.
 */
async function getPickupLocation(token) {
  if (process.env.SHIPROCKET_PICKUP_LOCATION && process.env.SHIPROCKET_PICKUP_LOCATION.trim()) {
    return process.env.SHIPROCKET_PICKUP_LOCATION.trim();
  }
  if (_cachedPickupLocation) return _cachedPickupLocation;

  try {
    const res = await axios.get(`${SHIPROCKET_BASE}/settings/company/pickup`, {
      headers: { Authorization: `Bearer ${token}` },
      timeout: 5000,
    });
    const list = res.data?.data?.shipping_address || [];
    const primary = list.find(a => a.is_primary_location && a.status === 1) || list.find(a => a.status === 1) || list[0];
    if (primary?.pickup_location) {
      _cachedPickupLocation = primary.pickup_location;
      return _cachedPickupLocation;
    }
  } catch {
    // Fall back to 'work' if pickup query fails
  }
  return 'work';
}

/**
 * Parse item weight string (e.g. '250g', '1kg') into kilograms.
 */
function parseItemWeightKg(weight) {
  if (!weight) return 0.25;
  if (typeof weight === 'number') return weight > 10 ? weight / 1000 : weight;
  const s = String(weight).trim().toLowerCase();
  if (s.endsWith('kg')) return parseFloat(s.slice(0, -2)) || 0.5;
  if (s.endsWith('g')) return (parseFloat(s.slice(0, -1)) || 250) / 1000;
  const n = parseFloat(s);
  return n > 10 ? n / 1000 : (n || 0.25);
}

/**
 * Build and validate the Shiprocket adhoc order payload from a MongoDB Order.
 */
function buildShiprocketPayload(order, pickupLocation = 'work') {
  if (!order?.orderId) throw new Error('Order ID is required');
  const addr = order.address || {};
  const phone = cleanPhone(addr.phone);
  const pincode = String(addr.pincode || '').replace(/\D/g, '');
  if (!addr.firstName || !addr.line1 || !addr.city || !addr.state) {
    throw new Error('Incomplete delivery address for Shiprocket');
  }
  if (phone.length !== 10) {
    throw new Error('Valid 10-digit customer phone is required for Shiprocket');
  }
  if (pincode.length !== 6) {
    throw new Error(`Invalid 6-digit pincode for Shiprocket: "${addr.pincode || ''}"`);
  }
  if (!Array.isArray(order.items) || order.items.length === 0) {
    throw new Error('Order has no items for Shiprocket');
  }

  const orderDate = new Date(order.createdAt || Date.now()).toISOString().split('T')[0];
  const totalWeightKg = Math.max(
    0.2,
    Number(order.items.reduce((sum, i) => sum + parseItemWeightKg(i.weight) * (i.qty || 1), 0).toFixed(2))
  );

  const rawCustomerEmail = String(addr.email || order.guestInfo?.email || '').trim();
  const fallbackBillingEmail = String(process.env.SHIPROCKET_EMAIL || 'swamybakery3@gmail.com').trim();
  const billingEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawCustomerEmail)
    ? rawCustomerEmail
    : fallbackBillingEmail;

  return {
    order_id:              order.orderId,
    order_date:            orderDate,
    pickup_location:       pickupLocation,
    billing_customer_name: addr.firstName,
    billing_last_name:     addr.lastName || '',
    billing_address:       addr.line1,
    billing_address_2:     addr.line2 || '',
    billing_city:          addr.city,
    billing_pincode:       pincode,
    billing_state:         addr.state,
    billing_country:       'India',
    billing_email:         billingEmail,
    billing_phone:         phone,
    shipping_is_billing:   true,
    payment_method:        order.payment?.method === 'cod' ? 'COD' : 'Prepaid',
    sub_total:             Math.max(0, (order.subtotal || 0) - (order.discount || 0)),
    length:                20,
    breadth:               15,
    height:                10,
    weight:                totalWeightKg,
    order_items: order.items.map((i, idx) => ({
      name:          i.name,
      sku:           `SKU-${i.id || i._id || idx + 1}`,
      units:         i.qty || 1,
      selling_price: i.price,
      discount:      0,
      tax:           0,
    })),
  };
}

/**
 * Map Shiprocket shipment status strings to Swamy Bakery Order status enum.
 */
function mapShiprocketStatusToOrderStatus(srStatus) {
  const s = String(srStatus || '').toLowerCase();
  if (!s) return null;
  if (s.includes('delivered') && !s.includes('undelivered')) return 'delivered';
  if (s.includes('out for delivery')) return 'out_for_delivery';
  if (s.includes('cancel') || s.includes('rto')) return 'cancelled';
  if (s.includes('picked up') || s.includes('in transit') || s.includes('shipped')) return 'out_for_delivery';
  if (s.includes('pickup scheduled') || s.includes('awb assigned')) return 'packed';
  return null;
}

/**
 * Idempotently synchronize an eligible confirmed MongoDB Order to Shiprocket.
 */
async function syncOrderToShiprocket(orderId, { force = false } = {}) {
  const lockKey = String(orderId || '').trim();
  if (lockKey && _inFlightShiprocketSync.has(lockKey)) {
    return _inFlightShiprocketSync.get(lockKey);
  }
  const runPromise = _executeSyncOrderToShiprocket(orderId, { force });
  if (lockKey) {
    _inFlightShiprocketSync.set(lockKey, runPromise);
  }
  try {
    return await runPromise;
  } finally {
    if (lockKey && _inFlightShiprocketSync.get(lockKey) === runPromise) {
      _inFlightShiprocketSync.delete(lockKey);
    }
  }
}

async function _executeSyncOrderToShiprocket(orderId, { force = false } = {}) {
  const order = await Order.findOne({ orderId });
  if (!order) {
    const err = new Error(`Order ${orderId} not found`);
    err.statusCode = 404;
    throw err;
  }

  // Do not push unpaid or cancelled orders
  if (order.status === 'pending' || order.status === 'cancelled') {
    order.shiprocketSyncStatus = 'skipped';
    order.shiprocketError = `Order status "${order.status}" is not eligible for Shiprocket`;
    order.shiprocketLastSyncAt = new Date();
    await order.save();
    return { synced: false, skipped: true, reason: order.shiprocketError, order };
  }

  // Strictly require verified paid status for online orders
  if (order.payment?.method !== 'cod' && order.payment?.status !== 'paid') {
    order.shiprocketSyncStatus = 'skipped';
    order.shiprocketError = `Unpaid order (payment status: "${order.payment?.status || 'unknown'}") is not eligible for Shiprocket`;
    order.shiprocketLastSyncAt = new Date();
    await order.save();
    return { synced: false, skipped: true, reason: order.shiprocketError, order };
  }

  // Never allow Razorpay test-mode orders to synchronize with live production Shiprocket
  if (String(order.payment?.mode || '').toLowerCase() === 'test' && process.env.ALLOW_TEST_SHIPROCKET_SYNC !== 'true') {
    order.shiprocketSyncStatus = 'skipped';
    order.shiprocketError = 'Test-mode payment order is blocked from production Shiprocket synchronization';
    order.shiprocketLastSyncAt = new Date();
    await order.save();
    return { synced: false, skipped: true, testBlocked: true, reason: order.shiprocketError, order };
  }

  // Duplicate prevention
  if (!force && (order.shiprocketOrderId || order.shiprocketShipmentId)) {
    return { synced: true, duplicate: true, order };
  }

  // Automated test override (dependency injection) — validates payload without calling real Shiprocket API
  if (_testShiprocketSyncHandler) {
    try {
      const payload = buildShiprocketPayload(order, process.env.SHIPROCKET_PICKUP_LOCATION || 'TestPickup');
      const mockData = await _testShiprocketSyncHandler(order, payload);
      order.shiprocketOrderId = mockData?.order_id ? String(mockData.order_id) : null;
      order.shiprocketShipmentId = mockData?.shipment_id ? String(mockData.shipment_id) : null;
      order.awbCode = mockData?.awb_code || order.awbCode || null;
      order.courierName = mockData?.courier_name || order.courierName || null;
      order.shiprocketStatus = mockData?.status || 'Order Created';
      order.shiprocketSyncStatus = 'synced';
      order.shiprocketLastSyncAt = new Date();
      order.shiprocketError = null;
      await order.save();
      return { synced: true, mocked: true, order, data: mockData };
    } catch (err) {
      const detail = err?.response?.data?.message || err?.message || 'Mock Shiprocket sync failed';
      order.shiprocketSyncStatus = 'failed';
      order.shiprocketLastSyncAt = new Date();
      order.shiprocketError = String(detail).slice(0, 500);
      await order.save();
      return { synced: false, mocked: true, error: order.shiprocketError, order };
    }
  }

  // Defense-in-depth: never call live Shiprocket API under NODE_ENV=test
  if (process.env.NODE_ENV === 'test') {
    order.shiprocketSyncStatus = 'skipped';
    order.shiprocketError = 'Real Shiprocket API calls are disabled in test environment';
    order.shiprocketLastSyncAt = new Date();
    await order.save();
    return { synced: false, skipped: true, reason: order.shiprocketError, order };
  }

  try {
    let token = await getSRToken();
    const pickupLocation = await getPickupLocation(token);
    const payload = buildShiprocketPayload(order, pickupLocation);

    let res;
    try {
      res = await axios.post(`${SHIPROCKET_BASE}/orders/create/adhoc`, payload, {
        headers: { Authorization: `Bearer ${token}` },
        timeout: 8000,
      });
    } catch (err) {
      if (err.response?.status === 401) {
        clearSRToken();
        token = await getSRToken(true);
        res = await axios.post(`${SHIPROCKET_BASE}/orders/create/adhoc`, payload, {
          headers: { Authorization: `Bearer ${token}` },
          timeout: 8000,
        });
      } else {
        throw err;
      }
    }

    order.shiprocketOrderId = res.data?.order_id ? String(res.data.order_id) : null;
    order.shiprocketShipmentId = res.data?.shipment_id ? String(res.data.shipment_id) : null;
    order.awbCode = res.data?.awb_code || order.awbCode || null;
    order.courierName = res.data?.courier_name || order.courierName || null;
    order.shiprocketStatus = res.data?.status || 'Order Created';
    order.shiprocketSyncStatus = 'synced';
    order.shiprocketLastSyncAt = new Date();
    order.shiprocketError = null;
    await order.save();

    return { synced: true, order, data: res.data };
  } catch (err) {
    const detail = err.response?.data?.message
      || (err.response?.data?.errors ? JSON.stringify(err.response.data.errors) : null)
      || err.message;
    order.shiprocketSyncStatus = 'failed';
    order.shiprocketLastSyncAt = new Date();
    order.shiprocketError = String(detail).slice(0, 500);
    await order.save();
    return { synced: false, error: order.shiprocketError, order };
  }
}

/**
 * Refresh shipment/AWB/status from Shiprocket for a synced order.
 */
async function refreshOrderShipmentStatus(orderId) {
  const order = await Order.findOne({ orderId });
  if (!order) {
    const err = new Error(`Order ${orderId} not found`);
    err.statusCode = 404;
    throw err;
  }
  if (!order.shiprocketOrderId && !order.awbCode) {
    const err = new Error('Order has not been synced to Shiprocket yet');
    err.statusCode = 400;
    throw err;
  }

  const oldStatus = order.status;

  const token = await getSRToken();
  if (order.awbCode) {
    const r = await axios.get(`${SHIPROCKET_BASE}/courier/track/awb/${order.awbCode}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const track = r.data?.tracking_data?.shipment_track?.[0];
    if (track) {
      order.shiprocketStatus = track.current_status || order.shiprocketStatus;
      order.courierName = track.courier_name || order.courierName;
      const mapped = mapShiprocketStatusToOrderStatus(order.shiprocketStatus);
      if (mapped) order.status = mapped;
    }
  } else if (order.shiprocketOrderId) {
    const r = await axios.get(`${SHIPROCKET_BASE}/orders/show/${order.shiprocketOrderId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const srData = r.data?.data;
    if (srData) {
      order.shiprocketStatus = srData.status || order.shiprocketStatus;
      const shipment = srData.shipments?.[0];
      if (shipment) {
        order.shiprocketShipmentId = shipment.id ? String(shipment.id) : order.shiprocketShipmentId;
        order.awbCode = shipment.awb || order.awbCode;
        order.courierName = shipment.courier || order.courierName;
      }
      const mapped = mapShiprocketStatusToOrderStatus(order.shiprocketStatus);
      if (mapped) order.status = mapped;
    }
  }

  order.shiprocketLastSyncAt = new Date();
  await order.save();
  if (order.status !== oldStatus) {
    sendOrderStatusPush(order).catch(() => {});
    dispatchOrderEmailAsync(order);
  }
  return order;
}

function getServiceabilityCacheKey(pincode, weight = 0.5) {
  const cleanPin = String(pincode || '').replace(/\D/g, '');
  const bucket = Math.max(0.5, Math.ceil((Number(weight) || 0.5) * 2) / 2);
  return `shiprocket:serviceability:${cleanPin}:${bucket}`;
}

function getCachedPincodeServiceability(pincode, weight = 0.5) {
  const cleanPin = String(pincode || '').replace(/\D/g, '');
  if (!/^\d{6}$/.test(cleanPin)) return null;
  return getCache(getServiceabilityCacheKey(cleanPin, weight)) || null;
}

/**
 * Check prepaid courier serviceability from Kanyakumari bakery pickup (629802) to destination pincode.
 * Uses a 10-minute in-memory TTL cache to eliminate redundant Shiprocket API latency.
 */
async function checkPincodeServiceability(pincode, weight = 0.5) {
  const cleanPin = String(pincode || '').replace(/\D/g, '');
  if (!/^\d{6}$/.test(cleanPin)) {
    const err = new Error('Valid 6-digit Indian pincode is required');
    err.statusCode = 400;
    throw err;
  }
  const cacheKey = getServiceabilityCacheKey(cleanPin, weight);
  const cached = getCache(cacheKey);
  if (cached) return { ...cached, cached: true };

  const pickupPostcode = String(process.env.BAKERY_PINCODE || '629802').trim();
  const safeWeight = Math.max(0.2, Number(weight) || 0.5);

  const token = await getSRToken();
  const r = await axios.get(`${SHIPROCKET_BASE}/courier/serviceability/`, {
    params: {
      pickup_postcode:   pickupPostcode,
      delivery_postcode: cleanPin,
      weight:            safeWeight,
      cod:               0, // Prepaid only (Razorpay)
    },
    headers: { Authorization: `Bearer ${token}` },
    timeout: 6000,
  });

  const couriers = (r.data?.data?.available_courier_companies || []).map(c => ({
    id:            c.courier_company_id,
    name:          c.courier_name,
    estimatedDays: c.estimated_delivery_days || null,
    etd:           c.etd || null,
    freightCharge: Math.round(Number(c.freight_charge || c.rate || 0)),
    rating:        c.rating || null,
  })).sort((a, b) => a.freightCharge - b.freightCharge);

  const cheapest = couriers[0] || null;
  const result = {
    pickupPincode:     pickupPostcode,
    pincode:           cleanPin,
    deliveryAvailable: couriers.length > 0,
    couriersCount:     couriers.length,
    shippingCharge:    cheapest ? cheapest.freightCharge : null,
    estimatedDays:     cheapest ? cheapest.estimatedDays : null,
    courierName:       cheapest ? cheapest.name : null,
    couriers:          couriers.slice(0, 5),
  };
  setCache(cacheKey, result, SERVICEABILITY_CACHE_TTL_MS);
  return result;
}

module.exports = {
  SHIPROCKET_BASE,
  setShiprocketSyncForTest,
  cleanPhone,
  clearSRToken,
  getSRToken,
  getPickupLocation,
  parseItemWeightKg,
  buildShiprocketPayload,
  mapShiprocketStatusToOrderStatus,
  syncOrderToShiprocket,
  refreshOrderShipmentStatus,
  getCachedPincodeServiceability,
  checkPincodeServiceability,
};
