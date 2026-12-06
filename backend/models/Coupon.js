const mongoose = require('mongoose');

const couponSchema = new mongoose.Schema({
  code:      { type: String, required: true, unique: true, uppercase: true, trim: true },
  discount:  { type: Number, required: true, min: 0 },
  type:      { type: String, enum: ['percent', 'flat'], default: 'percent' },
  min:       { type: Number, default: 499, min: 0 },
  uses:      { type: Number, default: 0, min: 0 },
  maxUses:   { type: Number, default: 100, min: 1 },
  expiresAt: { type: Date, default: null },
  active:    { type: Boolean, default: true },
}, { timestamps: true });

module.exports = mongoose.models.Coupon || mongoose.model('Coupon', couponSchema);
