const mongoose = require('mongoose');

const paymentSessionSchema = new mongoose.Schema({
  sessionId:                { type: String, required: true, unique: true },
  idempotencyKey:           { type: String, unique: true, sparse: true },
  razorpayOrderId:          { type: String, required: true, unique: true },
  razorpayPaymentId:        { type: String, default: null, index: true },
  userId:                   { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
  guestInfo:                { type: Object, default: null },
  items:                    { type: Array, default: [] },
  address:                  { type: Object, default: null },
  deliverySlot:             { type: String, default: '' },
  subtotal:                 { type: Number, default: 0 },
  discount:                 { type: Number, default: 0 },
  couponCode:               { type: String, default: null },
  deliveryCharge:           { type: Number, default: 0 },
  total:                    { type: Number, required: true },
  currency:                 { type: String, default: 'INR' },
  mode:                     { type: String, enum: ['test', 'live'], default: 'test' },
  status:                   { type: String, enum: ['created', 'processing', 'paid', 'failed', 'expired'], default: 'created', index: true },
  razorpayStatus:           { type: String, enum: ['created', 'authorized', 'captured', 'failed', 'refunded', 'unknown'], default: 'created', index: true },
  paymentTimestamp:         { type: Date, default: null },
  orderId:                  { type: String, default: null, index: true },
  failureReason:            { type: String, default: null },
  reconciliationStatus:     { type: String, enum: ['none', 'pending', 'required', 'reconciled', 'manual_investigation', 'failed'], default: 'pending', index: true },
  reconciledAt:             { type: Date, default: null },
  reconciledBy:             { type: String, default: null },
  lastVerifiedAt:           { type: Date, default: null },
  retryCount:               { type: Number, default: 0 },
  nextRetryAt:              { type: Date, default: null, index: true },
  lastError:                { type: String, default: null },
  needsInvestigationReason: { type: String, default: null },
  isOrphanPayment:          { type: Boolean, default: false },
  lockUntil:                { type: Date, default: null, index: true },
  lockOwner:                { type: String, default: null },
}, { timestamps: true });

paymentSessionSchema.index({ reconciliationStatus: 1, nextRetryAt: 1, lockUntil: 1 });

module.exports = mongoose.models.PaymentSession || mongoose.model('PaymentSession', paymentSessionSchema);
