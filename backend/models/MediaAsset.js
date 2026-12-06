const mongoose = require('mongoose');

const mediaAssetSchema = new mongoose.Schema({
  filename:    { type: String, required: true, unique: true, trim: true, index: true },
  contentType: { type: String, required: true },
  data:        { type: Buffer, required: true },
  size:        { type: Number, required: true },
  sha256:      { type: String, default: '', index: true },
}, { timestamps: true });

module.exports = mongoose.models.MediaAsset || mongoose.model('MediaAsset', mediaAssetSchema);
