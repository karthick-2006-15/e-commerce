const mongoose = require('mongoose');

function slugifyProduct(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

const productSchema = new mongoose.Schema({
  name:          { type: String, required: true },
  slug:          { type: String, unique: true, sparse: true, trim: true, lowercase: true, index: true },
  category:      { type: String, required: true, index: true },
  categories:    [{ type: mongoose.Schema.Types.ObjectId, ref: 'Category', index: true }],
  categoryNames: { type: [String], default: [], index: true },
  price:         { type: Number, required: true, index: true },
  pricePerKg:    { type: Number },
  oldPrice:      { type: Number, default: 0 },
  weight:        { type: String, default: '' },
  badge:         { type: String, default: '' },
  rating:        { type: Number, default: 4.5 },
  reviews:       { type: Number, default: 0 },
  emoji:         { type: String, default: '🍰' },
  image:         { type: String, default: '' },
  imagePublicId: { type: String, default: '', trim: true },
  imageStorage:  { type: String, enum: ['', 'cloudinary', 'mongodb', 'static', 'external'], default: '' },
  imageAlt:      { type: String, default: '', trim: true },
  description:   { type: String, default: '' },
  seoTitle:      { type: String, default: '', trim: true },
  seoDescription:{ type: String, default: '', trim: true },
  seoContent:    { type: String, default: '', trim: true },
  ingredients:   { type: String, default: '' },
  tags:          { type: [String], default: [] },
  stock:         { type: Number, default: 100 },
  active:        { type: Boolean, default: true, index: true },
}, { timestamps: true });

productSchema.pre('validate', function () {
  if (!this.slug && this.name) {
    this.slug = slugifyProduct(this.name);
  } else if (this.slug) {
    this.slug = slugifyProduct(this.slug);
  }
});

productSchema.index({ active: 1, category: 1, createdAt: -1 });
productSchema.index({ active: 1, categories: 1, createdAt: -1 });
productSchema.index({ active: 1, categoryNames: 1, createdAt: -1 });

const Product = mongoose.models.Product || mongoose.model('Product', productSchema);
Product.slugify = slugifyProduct;

module.exports = Product;