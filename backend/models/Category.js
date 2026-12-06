const mongoose = require('mongoose');

function slugifyCategory(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

const categorySchema = new mongoose.Schema({
  name:           { type: String, required: true, unique: true, trim: true },
  slug:           { type: String, unique: true, sparse: true, trim: true, lowercase: true, index: true },
  displayHeading: { type: String, default: '', trim: true },
  seoTitle:       { type: String, default: '', trim: true },
  seoDescription: { type: String, default: '', trim: true },
  introText:      { type: String, default: '', trim: true },
  emoji:          { type: String, default: '📦' },
  image:          { type: String, default: '' },
  imagePublicId:  { type: String, default: '', trim: true },
  imageStorage:   { type: String, enum: ['', 'cloudinary', 'mongodb', 'static', 'external'], default: '' },
}, { timestamps: true });

categorySchema.pre('validate', function () {
  if (!this.slug && this.name) {
    this.slug = slugifyCategory(this.name);
  } else if (this.slug) {
    this.slug = slugifyCategory(this.slug);
  }
});

const Category = mongoose.models.Category || mongoose.model('Category', categorySchema);
Category.slugify = slugifyCategory;

module.exports = Category;
