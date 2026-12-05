const mongoose = require('mongoose');

const storeSettingsSchema = new mongoose.Schema({
  key:            { type: String, required: true, unique: true, default: 'default' },
  storeName:      { type: String, default: 'Swamy Bakery' },
  tagline:        { type: String, default: 'Freshly Baked Happiness Delivered' },
  phone:          { type: String, default: '+91 9080729355' },
  email:          { type: String, default: 'swamybakery3@gmail.com' },
  address:        { type: String, default: 'Kanyakumari, Tamil Nadu – 629802' },
  freeDeliveryAbove: { type: Number, default: 499, min: 0 },
  deliveryCharge: { type: Number, default: 49, min: 0 },
  updatedBy:      { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
}, { timestamps: true });

module.exports = mongoose.models.StoreSettings || mongoose.model('StoreSettings', storeSettingsSchema);
