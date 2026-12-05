const mongoose = require('mongoose');

const productSchema = new mongoose.Schema({
  name:        { type: String, required: true },
  category:    { type: String, required: true, index: true },
  price:       { type: Number, required: true, index: true },
  pricePerKg:  { type: Number },
  oldPrice:    { type: Number, default: 0 },
  weight:      { type: String, default: '' },
  badge:       { type: String, default: '' },
  rating:      { type: Number, default: 4.5 },
  reviews:     { type: Number, default: 0 },
  emoji:       { type: String, default: '🍰' },
  image:       { type: String, default: '' },
  description: { type: String, default: '' },
  ingredients: { type: String, default: '' },
  tags:        { type: [String], default: [] },
  stock:       { type: Number, default: 100 },
  active:      { type: Boolean, default: true, index: true },
}, { timestamps: true });

productSchema.index({ active: 1, category: 1, createdAt: -1 });

module.exports = mongoose.model('Product', productSchema);