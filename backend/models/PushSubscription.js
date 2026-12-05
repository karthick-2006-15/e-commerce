const mongoose = require('mongoose');

const notificationPrefsSchema = new mongoose.Schema({
  transactional: {
    orderConfirmed: { type: Boolean, default: true },
    orderShipped:   { type: Boolean, default: true },
    outForDelivery: { type: Boolean, default: true },
    orderDelivered: { type: Boolean, default: true },
  },
  promotional: {
    newOffers:         { type: Boolean, default: false },
    festivalDiscounts: { type: Boolean, default: false },
    newProducts:       { type: Boolean, default: false },
    specialCoupons:    { type: Boolean, default: false },
  },
}, { _id: false });

const pushSubscriptionSchema = new mongoose.Schema({
  endpoint:    { type: String, required: true, unique: true },
  keys: {
    p256dh:    { type: String, required: true },
    auth:      { type: String, required: true },
  },
  userId:      { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
  orderIds:    { type: [String], default: [], index: true },
  orderOptIn:  { type: Boolean, default: true },
  promoOptIn:  { type: Boolean, default: false, index: true },
  preferences: { type: notificationPrefsSchema, default: () => ({}) },
  userAgent:   { type: String, default: '' },
}, { timestamps: true });

module.exports = mongoose.models.PushSubscription || mongoose.model('PushSubscription', pushSubscriptionSchema);
