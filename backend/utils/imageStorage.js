const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PRODUCT_IMG_DIR = path.join(__dirname, '../../frontend/assets/products');

function isBase64Image(val) {
  return typeof val === 'string' && /^data:image\/(png|jpe?g|webp|gif);base64,/i.test(val.trim());
}

function isSafeImage(val) {
  if (!val) return true;
  const s = String(val).trim();
  return /^https?:\/\//i.test(s) || /^\/?assets\//i.test(s) || isBase64Image(s);
}

/**
 * If `imageVal` is a base64 data URI, persist it to frontend/assets/products/
 * and return its static asset URL (`/assets/products/...`) so MongoDB documents
 * remain small and fast. Returns original value for regular URLs/paths.
 */
function persistImageIfBase64(imageVal, nameHint = 'product') {
  if (!isBase64Image(imageVal)) return imageVal;
  const match = imageVal.trim().match(/^data:image\/(png|jpe?g|webp|gif);base64,(.+)$/i);
  if (!match) return imageVal;

  const rawExt = match[1].toLowerCase();
  const ext = rawExt === 'jpeg' ? 'jpg' : rawExt;
  const buf = Buffer.from(match[2], 'base64');
  if (!buf.length) throw new Error('Invalid empty base64 image');

  fs.mkdirSync(PRODUCT_IMG_DIR, { recursive: true });
  const slug = String(nameHint || 'product')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 32) || 'product';
  const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 10);
  const filename = `${slug}-${hash}.${ext}`;
  const fullPath = path.join(PRODUCT_IMG_DIR, filename);

  if (!fs.existsSync(fullPath)) {
    fs.writeFileSync(fullPath, buf);
  }
  const stat = fs.statSync(fullPath);
  if (!stat.size) throw new Error('Failed to verify written product image file');

  return `/assets/products/${filename}`;
}

/**
 * Strip base64 data URIs from order item snapshots so orders never bloat MongoDB.
 */
function sanitizeOrderItemImage(imageVal) {
  if (!imageVal) return '';
  const s = String(imageVal).trim();
  if (s.startsWith('data:image/')) return '';
  return s;
}

module.exports = {
  PRODUCT_IMG_DIR,
  isBase64Image,
  isSafeImage,
  persistImageIfBase64,
  sanitizeOrderItemImage,
};
