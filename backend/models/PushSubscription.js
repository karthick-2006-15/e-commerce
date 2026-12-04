const mongoose = require('mongoose');

const pushSubscriptionSchema = new mongoose.Schema({
  endpoint:   { type: String, required: true, unique: true },
  keys: {
    p256dh:   { type: String, required: true },
    auth:     { type: String, required: true },
  },
  userId:     { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
  orderIds:   { type: [String], default: [], index: true },
  orderOptIn: { type: Boolean, default: true },
  promoOptIn: { type: Boolean, default: false, index: true },
  userAgent:  { type: String, default: '' },
}, { timestamps: true });

module.exports = mongoose.models.PushSubscription || mongoose.model('PushSubscription', pushSubscriptionSchema);
