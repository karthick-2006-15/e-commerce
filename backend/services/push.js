const webpush = require('web-push');
const PushSubscription = require('../models/PushSubscription');

let _vapidConfigured = false;

function ensureVapid() {
  if (_vapidConfigured) return true;
  const pub = process.env.VAPID_PUBLIC_KEY;
  const priv = process.env.VAPID_PRIVATE_KEY;
  const subj = process.env.VAPID_SUBJECT || 'mailto:swamybakery3@gmail.com';
  if (!pub || !priv) return false;
  webpush.setVapidDetails(subj, pub, priv);
  _vapidConfigured = true;
  return true;
}

const STATUS_MESSAGES = {
  confirmed:        { title: 'Order Confirmed', body: 'Your Swamy Bakery order #{orderId} is confirmed and will be freshly prepared!' },
  preparing:        { title: 'Preparing Your Snacks', body: 'Our kitchen is freshly preparing your order #{orderId}.' },
  packed:           { title: 'Order Packed & Ready', body: 'Your order #{orderId} has been packed with care.' },
  out_for_delivery: { title: 'Out for Delivery', body: 'Your Swamy Bakery order #{orderId} is on its way!' },
  delivered:        { title: 'Order Delivered', body: 'Order #{orderId} has been delivered. Enjoy your snacks!' },
  cancelled:        { title: 'Order Cancelled', body: 'Your order #{orderId} was cancelled.' },
};

async function sendToSubscription(sub, payload) {
  try {
    await webpush.sendNotification(
      { endpoint: sub.endpoint, keys: sub.keys },
      JSON.stringify(payload)
    );
    return { ok: true };
  } catch (err) {
    if (err.statusCode === 404 || err.statusCode === 410) {
      await PushSubscription.deleteOne({ _id: sub._id }).catch(() => {});
    }
    return { ok: false, statusCode: err.statusCode, error: err.message };
  }
}

/**
 * Send a real-time Web Push notification for an order status change.
 */
async function sendOrderStatusPush(order) {
  if (!order || !ensureVapid()) return { sent: 0 };
  const tmpl = STATUS_MESSAGES[order.status];
  if (!tmpl) return { sent: 0 };

  const orClauses = [{ orderIds: order.orderId }];
  if (order.userId) orClauses.push({ userId: order.userId });

  const subs = await PushSubscription.find({
    orderOptIn: true,
    $or: orClauses,
  }).lean();

  if (!subs.length) return { sent: 0 };

  const payload = {
    title: tmpl.title,
    body: tmpl.body.replace('{orderId}', order.orderId),
    url: `/#myorders`,
    tag: `order-${order.orderId}`,
    icon: '/assets/icon-192.png',
    badge: '/assets/icon-192.png',
  };

  const results = await Promise.all(subs.map(s => sendToSubscription(s, payload)));
  return { sent: results.filter(r => r.ok).length, total: subs.length };
}

/**
 * Send a promotional Web Push campaign to customers who explicitly opted in.
 */
async function sendPromoCampaignPush({ title, body, url = '/#shop' }) {
  if (!ensureVapid()) {
    throw new Error('VAPID keys are not configured');
  }
  const subs = await PushSubscription.find({ promoOptIn: true }).lean();
  if (!subs.length) return { sent: 0, failed: 0, total: 0 };

  const payload = {
    title,
    body,
    url,
    tag: `promo-${Date.now()}`,
    icon: '/assets/icon-192.png',
    badge: '/assets/icon-192.png',
  };

  const results = await Promise.all(subs.map(s => sendToSubscription(s, payload)));
  const sent = results.filter(r => r.ok).length;
  return { sent, failed: subs.length - sent, total: subs.length };
}

module.exports = {
  ensureVapid,
  sendOrderStatusPush,
  sendPromoCampaignPush,
};
