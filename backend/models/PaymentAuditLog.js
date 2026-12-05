const mongoose = require('mongoose');

const paymentAuditLogSchema = new mongoose.Schema({
  paymentId:                   { type: String, default: null, index: true },
  sessionId:                   { type: String, default: null, index: true },
  razorpayOrderId:             { type: String, default: null, index: true },
  orderId:                     { type: String, default: null, index: true },
  previousStatus:              { type: String, default: null },
  newStatus:                   { type: String, default: null },
  previousReconciliationStatus:{ type: String, default: null },
  newReconciliationStatus:     { type: String, default: null },
  result:                      {
    type: String,
    enum: ['reconciled', 'verified_no_capture', 'already_confirmed', 'failed', 'flagged_investigation', 'skipped'],
    required: true,
    index: true,
  },
  errorDetails:                { type: String, default: null },
  retryCount:                  { type: Number, default: 0 },
  trigger:                     { type: String, enum: ['automatic', 'manual', 'webhook', 'customer_reconcile', 'checkout'], default: 'automatic' },
  adminId:                     { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  adminEmail:                  { type: String, default: null },
  processedAt:                 { type: Date, default: Date.now, index: true },
}, { timestamps: true });

module.exports = mongoose.models.PaymentAuditLog || mongoose.model('PaymentAuditLog', paymentAuditLogSchema);
