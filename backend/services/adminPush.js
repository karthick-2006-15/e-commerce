const webpush = require('web-push');
const AdminPushSubscription = require('../models/AdminPushSubscription');
const Order = require('../models/Order');
const { ensureVapid } = require('./push');

const DEFAULT_ADMIN_PREFS = {
  newOrder: true,
  orderCancelled: true,
  reconciliationAlert: true,
  lowStock: true,
  shiprocketFailure: true,
  shiprocketUpdate: true,
};

let _testAdminPushSender = null;

function setAdminPushSenderForTest(fn) {
  _testAdminPushSender = typeof fn === 'function' ? fn : null;
}

function normalizeAdminPushPrefs(input = {}, fallback = DEFAULT_ADMIN_PREFS) {
  const keys = Object.keys(DEFAULT_ADMIN_PREFS);
  const out = {};
  for (const k of keys) {
    out[k] = typeof input?.[k] === 'boolean' ? input[k] : Boolean(fallback?.[k] ?? true);
  }
  return out;
}

async function sendToAdminSub(sub, payload) {
  try {
    if (_testAdminPushSender) {
      await _testAdminPushSender({ endpoint: sub.endpoint, keys: sub.keys, adminId: sub.adminId }, payload);
    } else {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: sub.keys },
        JSON.stringify(payload)
      );
    }
    return { ok: true };
  } catch (err) {
    if (err.statusCode === 404 || err.statusCode === 410) {
      await AdminPushSubscription.deleteOne({ _id: sub._id }).catch(() => {});
    }
    return { ok: false, statusCode: err.statusCode, error: err.message };
  }
}

/**
 * Send a deduplicated Web Push alert to all subscribed administrator devices
 * that have the requested alert type enabled.
 */
async function sendAdminAlert({
  type = 'newOrder',
  title,
  body,
  url = '/admin/#orders',
  tag = null,
  orderIdForDedupe = null,
  dedupeKey = null,
  targetAdminId = null,
}) {
  if (!title || !body) return { sent: 0, total: 0 };
  if (!_testAdminPushSender && !ensureVapid()) return { sent: 0, total: 0 };

  // Atomic order-scoped deduplication to prevent duplicate admin alerts
  if (orderIdForDedupe && dedupeKey) {
    const marker = `admin:${dedupeKey}`;
    const claimed = await Order.findOneAndUpdate(
      { orderId: orderIdForDedupe, notifiedStatuses: { $ne: marker } },
      { $addToSet: { notifiedStatuses: marker } },
      { returnDocument: 'after' }
    );
    if (!claimed) {
      return { sent: 0, total: 0, deduplicated: true };
    }
  }

  const query = {};
  if (targetAdminId) query.adminId = targetAdminId;
  const subs = await AdminPushSubscription.find(query).lean();

  const eligible = subs.filter(s => {
    if (!type || type === 'test') return true;
    const prefs = s.preferences || DEFAULT_ADMIN_PREFS;
    return prefs[type] !== false;
  });

  if (!eligible.length) return { sent: 0, total: 0 };

  const payload = {
    title,
    body,
    url,
    tag: tag || `admin-${type}-${Date.now()}`,
    icon: '/assets/admin-icon-192.png',
    badge: '/assets/admin-icon-192.png',
  };

  const results = await Promise.all(eligible.map(s => sendToAdminSub(s, payload)));
  const sent = results.filter(r => r.ok).length;
  return { sent, failed: eligible.length - sent, total: eligible.length };
}

module.exports = {
  DEFAULT_ADMIN_PREFS,
  normalizeAdminPushPrefs,
  setAdminPushSenderForTest,
  sendAdminAlert,
};
