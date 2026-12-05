const mongoose = require('mongoose');

const adminPushSubscriptionSchema = new mongoose.Schema({
  endpoint:    { type: String, required: true, unique: true },
  keys: {
    p256dh:    { type: String, required: true },
    auth:      { type: String, required: true },
  },
  adminId:     { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  deviceLabel: { type: String, default: 'Admin Device' },
  userAgent:   { type: String, default: '' },
  preferences: {
    newOrder:            { type: Boolean, default: true },
    orderCancelled:      { type: Boolean, default: true },
    reconciliationAlert: { type: Boolean, default: true },
    lowStock:            { type: Boolean, default: true },
    shiprocketFailure:   { type: Boolean, default: true },
    shiprocketUpdate:    { type: Boolean, default: true },
  },
}, { timestamps: true });

module.exports = mongoose.models.AdminPushSubscription
  || mongoose.model('AdminPushSubscription', adminPushSubscriptionSchema);
