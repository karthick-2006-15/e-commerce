const webpush = require('web-push');
const PushSubscription = require('../models/PushSubscription');
const Order = require('../models/Order');

let _vapidConfigured = false;
let _testPushSender = null;

function setWebPushSenderForTest(fn) {
  _testPushSender = typeof fn === 'function' ? fn : null;
}

const DEFAULT_PREFERENCES = {
  transactional: {
    orderConfirmed: true,
    orderShipped:   true,
    outForDelivery: true,
    orderDelivered: true,
  },
  promotional: {
    newOffers:         false,
    festivalDiscounts: false,
    newProducts:       false,
    specialCoupons:    false,
  },
};

function normalizeNotificationPrefs(input = {}, fallback = DEFAULT_PREFERENCES) {
  const t = input?.transactional || {};
  const p = input?.promotional || {};
  const ft = fallback?.transactional || DEFAULT_PREFERENCES.transactional;
  const fp = fallback?.promotional || DEFAULT_PREFERENCES.promotional;

  const transactional = {
    orderConfirmed: typeof t.orderConfirmed === 'boolean' ? t.orderConfirmed : Boolean(ft.orderConfirmed),
    orderShipped:   typeof t.orderShipped   === 'boolean' ? t.orderShipped   : Boolean(ft.orderShipped),
    outForDelivery: typeof t.outForDelivery === 'boolean' ? t.outForDelivery : Boolean(ft.outForDelivery),
    orderDelivered: typeof t.orderDelivered === 'boolean' ? t.orderDelivered : Boolean(ft.orderDelivered),
  };
  const promotional = {
    newOffers:         typeof p.newOffers         === 'boolean' ? p.newOffers         : Boolean(fp.newOffers),
    festivalDiscounts: typeof p.festivalDiscounts === 'boolean' ? p.festivalDiscounts : Boolean(fp.festivalDiscounts),
    newProducts:       typeof p.newProducts       === 'boolean' ? p.newProducts       : Boolean(fp.newProducts),
    specialCoupons:    typeof p.specialCoupons    === 'boolean' ? p.specialCoupons    : Boolean(fp.specialCoupons),
  };

  const orderOptIn = Object.values(transactional).some(Boolean);
  const promoOptIn = Object.values(promotional).some(Boolean);
  return { preferences: { transactional, promotional }, orderOptIn, promoOptIn };
}

function cleanEnv(val) {
  let s = String(val || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function getVapidConfigStatus() {
  const pub = cleanEnv(process.env.VAPID_PUBLIC_KEY);
  const priv = cleanEnv(process.env.VAPID_PRIVATE_KEY);
  const subj = cleanEnv(process.env.VAPID_SUBJECT || 'mailto:swamybakery3@gmail.com');
  return {
    configured: Boolean(pub && priv),
    hasPublicKey: Boolean(pub),
    hasPrivateKey: Boolean(priv),
    hasSubject: Boolean(subj),
  };
}

function ensureVapid() {
  if (_vapidConfigured) return true;
  const pub = cleanEnv(process.env.VAPID_PUBLIC_KEY);
  const priv = cleanEnv(process.env.VAPID_PRIVATE_KEY);
  const subj = cleanEnv(process.env.VAPID_SUBJECT || 'mailto:swamybakery3@gmail.com');
  if (!pub || !priv) return false;
  try {
    webpush.setVapidDetails(subj, pub, priv);
    _vapidConfigured = true;
    return true;
  } catch (err) {
    console.error('Invalid VAPID configuration:', err.message);
    return false;
  }
}

const STATUS_MESSAGES = {
  confirmed:        { prefKey: 'orderConfirmed', title: 'Order Confirmed', body: 'Your Swamy Bakery order #{orderId} is confirmed and will be freshly prepared!' },
  packed:           { prefKey: 'orderShipped',   title: 'Order Packed & Shipped', body: 'Your Swamy Bakery order #{orderId} has been packed and handed over for shipping.' },
  shipped:          { prefKey: 'orderShipped',   title: 'Order Shipped', body: 'Your Swamy Bakery order #{orderId} has been shipped!' },
  out_for_delivery: { prefKey: 'outForDelivery', title: 'Out for Delivery', body: 'Your Swamy Bakery order #{orderId} is out for delivery!' },
  delivered:        { prefKey: 'orderDelivered', title: 'Order Delivered', body: 'Order #{orderId} has been delivered. Enjoy your snacks!' },
  cancelled:        { prefKey: 'orderConfirmed', title: 'Order Cancelled', body: 'Your order #{orderId} was cancelled.' },
};

async function sendToSubscription(sub, payload) {
  try {
    if (_testPushSender) {
      await _testPushSender({ endpoint: sub.endpoint, keys: sub.keys }, payload);
    } else {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: sub.keys },
        JSON.stringify(payload)
      );
    }
    return { ok: true };
  } catch (err) {
    if (err.statusCode === 404 || err.statusCode === 410) {
      await PushSubscription.deleteOne({ _id: sub._id }).catch(() => {});
    }
    return { ok: false, statusCode: err.statusCode, error: err.message };
  }
}

/**
 * Send a real-time Web Push notification for an order status change (deduplicated per order + status).
 */
async function sendOrderStatusPush(order) {
  if (!order || !order.orderId || !ensureVapid()) return { sent: 0 };
  const statusKey = String(order.status || '').toLowerCase();
  const tmpl = STATUS_MESSAGES[statusKey];
  if (!tmpl) return { sent: 0 };

  // Atomic deduplication: ensure the same status notification is never sent twice for the same order
  const dedupeResult = await Order.findOneAndUpdate(
    { orderId: order.orderId, notifiedStatuses: { $ne: statusKey } },
    { $addToSet: { notifiedStatuses: statusKey } },
    { returnDocument: 'after' }
  );
  if (!dedupeResult) {
    return { sent: 0, deduplicated: true };
  }

  const orClauses = [{ orderIds: order.orderId }];
  if (order.userId) orClauses.push({ userId: order.userId });

  const subs = await PushSubscription.find({
    orderOptIn: true,
    $or: orClauses,
  }).lean();

  // Filter by granular transactional preference
  const eligible = subs.filter(s => {
    const tPrefs = s.preferences?.transactional;
    if (!tPrefs) return true; // legacy subscriptions default to opted-in
    return tPrefs[tmpl.prefKey] !== false;
  });

  if (!eligible.length) return { sent: 0, total: 0 };

  const payload = {
    title: tmpl.title,
    body: tmpl.body.replace('{orderId}', order.orderId),
    url: '/#myorders',
    tag: `order-${order.orderId}-${statusKey}`,
    icon: '/assets/icon-192.png',
    badge: '/assets/icon-192.png',
  };

  const results = await Promise.all(eligible.map(s => sendToSubscription(s, payload)));
  return { sent: results.filter(r => r.ok).length, total: eligible.length };
}

/**
 * Send a promotional Web Push campaign strictly to customers who explicitly opted in.
 */
async function sendPromoCampaignPush({ title, body, url = '/#shop', category = 'newOffers' }) {
  if (!ensureVapid()) {
    throw new Error('VAPID keys are not configured');
  }
  const subs = await PushSubscription.find({ promoOptIn: true }).lean();
  const validCat = ['newOffers', 'festivalDiscounts', 'newProducts', 'specialCoupons'].includes(category)
    ? category
    : null;
  const eligible = subs.filter(s => {
    const pPrefs = s.preferences?.promotional;
    if (!pPrefs) return Boolean(s.promoOptIn);
    return validCat ? Boolean(pPrefs[validCat]) : Object.values(pPrefs).some(Boolean);
  });

  if (!eligible.length) return { sent: 0, failed: 0, total: 0 };

  const payload = {
    title,
    body,
    url,
    tag: `promo-${Date.now()}`,
    icon: '/assets/icon-192.png',
    badge: '/assets/icon-192.png',
  };

  const results = await Promise.all(eligible.map(s => sendToSubscription(s, payload)));
  const sent = results.filter(r => r.ok).length;
  return { sent, failed: eligible.length - sent, total: eligible.length };
}

module.exports = {
  DEFAULT_PREFERENCES,
  normalizeNotificationPrefs,
  getVapidConfigStatus,
  ensureVapid,
  setWebPushSenderForTest,
  sendOrderStatusPush,
  sendPromoCampaignPush,
};
