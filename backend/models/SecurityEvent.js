const mongoose = require('mongoose');

const securityEventSchema = new mongoose.Schema({
  type: {
    type: String,
    required: true,
    enum: [
      'failed_login',
      'unauthorized_admin_attempt',
      'payment_signature_failed',
      'webhook_signature_failed',
      'duplicate_payment_attempt',
      'shiprocket_sync_failed',
      'rate_limit_hit',
      'admin_action',
    ],
    index: true,
  },
  severity: { type: String, enum: ['info', 'warning', 'critical'], default: 'warning', index: true },
  ip:       { type: String, default: '' },
  userId:   { type: String, default: null },
  path:     { type: String, default: '' },
  detail:   { type: String, default: '' },
}, { timestamps: true });

securityEventSchema.index({ createdAt: -1 });

module.exports = mongoose.models.SecurityEvent || mongoose.model('SecurityEvent', securityEventSchema);
