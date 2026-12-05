const mongoose = require('mongoose');

const addressSchema = new mongoose.Schema({
  name:      { type: String, required: true, trim: true },
  phone:     { type: String, required: true, trim: true },
  house:     { type: String, default: '', trim: true },
  street:    { type: String, required: true, trim: true },
  area:      { type: String, default: '', trim: true },
  city:      { type: String, required: true, trim: true },
  state:     { type: String, required: true, trim: true },
  pincode:   { type: String, required: true, trim: true },
  landmark:  { type: String, default: '', trim: true },
  lat:       { type: Number, default: null },
  lng:       { type: Number, default: null },
  isDefault: { type: Boolean, default: false },
}, { timestamps: true });

const userSchema = new mongoose.Schema({
  name:     { type: String, required: true },
  email:    { type: String, required: true, unique: true, lowercase: true },
  phone:    { type: String, default: '' },
  password: { type: String, required: true },
  role:     { type: String, enum: ['user', 'admin'], default: 'user' },
  mustChangePassword: { type: Boolean, default: false },
  tokenVersion:       { type: Number, default: 0 },
  passwordChangedAt:  { type: Date, default: null },
  passwordReset: {
    otpHash:             { type: String, default: null },
    otpExpiresAt:        { type: Date, default: null },
    otpAttempts:         { type: Number, default: 0 },
    otpSentAt:           { type: Date, default: null },
    resetTokenHash:      { type: String, default: null },
    resetTokenExpiresAt: { type: Date, default: null },
  },
  addresses: { type: [addressSchema], default: [] },
  notificationPreferences: {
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
  },
}, { timestamps: true });

module.exports = mongoose.model('User', userSchema);