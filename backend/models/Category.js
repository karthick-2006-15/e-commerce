const mongoose = require('mongoose');

const categorySchema = new mongoose.Schema({
  name:  { type: String, required: true, unique: true, trim: true },
  emoji: { type: String, default: '📦' },
  image: { type: String, default: '' },
}, { timestamps: true });

module.exports = mongoose.models.Category || mongoose.model('Category', categorySchema);
