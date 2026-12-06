const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const axios = require('axios');
const mongoose = require('mongoose');
const MediaAsset = require('../models/MediaAsset');

const PRODUCT_IMG_DIR = path.join(__dirname, '../../frontend/assets/products');
const MAX_IMAGE_BYTES = 2 * 1024 * 1024; // 2 MB decoded image limit

const CONTENT_TYPE_BY_EXT = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
};

let _testCloudinaryHandlers = null;
let _onCacheEvict = null;
let _lastCloudinaryError = null;

function setCloudinaryHandlersForTest(handlers) {
  _testCloudinaryHandlers = handlers || null;
  if (!handlers) _lastCloudinaryError = null;
}

function registerMediaCacheEvictor(fn) {
  _onCacheEvict = typeof fn === 'function' ? fn : null;
}

function cleanEnvValue(val) {
  let s = String(val || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function getCloudinaryConfig() {
  let cloudName = cleanEnvValue(process.env.CLOUDINARY_CLOUD_NAME);
  let apiKey = cleanEnvValue(process.env.CLOUDINARY_API_KEY);
  let apiSecret = cleanEnvValue(process.env.CLOUDINARY_API_SECRET);

  // Also support standard CLOUDINARY_URL=cloudinary://<api_key>:<api_secret>@<cloud_name>
  const cloudinaryUrl = cleanEnvValue(process.env.CLOUDINARY_URL);
  if ((!cloudName || !apiKey || !apiSecret) && cloudinaryUrl && /^cloudinary:\/\//i.test(cloudinaryUrl)) {
    try {
      const parsed = new URL(cloudinaryUrl);
      if (!apiKey && parsed.username) apiKey = decodeURIComponent(parsed.username).trim();
      if (!apiSecret && parsed.password) apiSecret = decodeURIComponent(parsed.password).trim();
      if (!cloudName && parsed.hostname) cloudName = parsed.hostname.trim();
    } catch {}
  }

  const folder = cleanEnvValue(process.env.CLOUDINARY_FOLDER || 'swamybakery/products').replace(/^\/+|\/+$/g, '');
  const enabled = Boolean(cloudName && apiKey && apiSecret);
  return { enabled, cloudName, apiKey, apiSecret, folder };
}

function getCloudinaryHealth() {
  const cfg = getCloudinaryConfig();
  return {
    configured: cfg.enabled,
    cloudName: cfg.cloudName || null,
    hasApiKey: Boolean(cfg.apiKey),
    hasApiSecret: Boolean(cfg.apiSecret),
    folder: cfg.folder,
    lastError: _lastCloudinaryError,
  };
}

function isBase64Image(val) {
  return typeof val === 'string' && /^data:image\/(png|jpe?g|webp|gif);base64,/i.test(val.trim());
}

function isSafeImage(val) {
  if (!val) return true;
  const s = String(val).trim();
  return /^https?:\/\//i.test(s) || /^\/?assets\//i.test(s) || /^\/api\/media\/[a-z0-9._-]+$/i.test(s) || isBase64Image(s);
}

function hasValidImageMagicBytes(buf, ext) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return false;
  if (ext === 'png') {
    return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  }
  if (ext === 'jpg' || ext === 'jpeg') {
    return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (ext === 'gif') {
    return buf.slice(0, 3).toString('ascii') === 'GIF';
  }
  if (ext === 'webp') {
    return buf.length >= 12 && buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP';
  }
  return false;
}

function parseBase64Image(imageVal, nameHint = 'product') {
  const match = imageVal.trim().match(/^data:image\/(png|jpe?g|webp|gif);base64,(.+)$/i);
  if (!match) return null;
  const rawExt = match[1].toLowerCase();
  const ext = rawExt === 'jpeg' ? 'jpg' : rawExt;
  const contentType = CONTENT_TYPE_BY_EXT[ext] || 'image/jpeg';
  const buf = Buffer.from(match[2], 'base64');
  if (!buf.length) {
    const err = new Error('Invalid empty base64 image');
    err.statusCode = 400;
    throw err;
  }
  if (buf.length > MAX_IMAGE_BYTES) {
    const err = new Error('Image exceeds maximum allowed size of 2MB');
    err.statusCode = 400;
    throw err;
  }
  if (!hasValidImageMagicBytes(buf, ext)) {
    const err = new Error(`Invalid or corrupted ${ext.toUpperCase()} image file`);
    err.statusCode = 400;
    throw err;
  }

  const slug = String(nameHint || 'product')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 32) || 'product';
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const hash = sha256.slice(0, 10);
  const filename = `${slug}-${hash}.${ext}`;
  const stem = `${slug}-${hash}`;
  return { buf, ext, filename, stem, contentType, sha256 };
}

function signCloudinaryParams(params, apiSecret) {
  const sorted = Object.keys(params)
    .filter(k => params[k] !== undefined && params[k] !== null && params[k] !== '')
    .sort()
    .map(k => `${k}=${params[k]}`)
    .join('&');
  return crypto.createHash('sha1').update(`${sorted}${apiSecret}`).digest('hex');
}

function optimizeCloudinaryUrl(secureUrl) {
  if (!secureUrl || !secureUrl.includes('/image/upload/')) return secureUrl;
  if (secureUrl.includes('/image/upload/f_auto')) return secureUrl;
  return secureUrl.replace('/image/upload/', '/image/upload/f_auto,q_auto,w_900,c_limit/');
}

function formatCloudinaryAxiosError(err, action = 'upload') {
  const upstreamStatus = err?.response?.status || err?.status || null;
  const cloudMsg = err?.response?.data?.error?.message
    || (typeof err?.response?.data?.error === 'string' ? err.response.data.error : '')
    || err?.message
    || 'Cloudinary request failed';
  // Never expose api_secret or raw signatures in client-visible messages
  const safeReason = String(cloudMsg).replace(/Invalid Signature\s+[a-f0-9]+/i, 'Invalid Signature').slice(0, 220);
  _lastCloudinaryError = {
    action,
    upstreamStatus,
    message: safeReason,
    at: new Date().toISOString(),
  };
  const wrapped = new Error(
    upstreamStatus === 401
      ? `Cloudinary authentication failed (${safeReason}). Verify CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET in Render.`
      : `Cloudinary ${action} failed${upstreamStatus ? ` (HTTP ${upstreamStatus})` : ''}: ${safeReason}`
  );
  // Map upstream Cloudinary failures (including upstream 401) to HTTP 502 so they NEVER masquerade as Admin JWT 401
  wrapped.statusCode = 502;
  wrapped.code = upstreamStatus === 401 ? 'CLOUDINARY_AUTH_ERROR' : 'CLOUDINARY_UPLOAD_ERROR';
  wrapped.upstreamStatus = upstreamStatus;
  return wrapped;
}

async function uploadToCloudinary({ buf, contentType, stem }) {
  const cfg = getCloudinaryConfig();
  const publicId = `${cfg.folder}/${stem}`;

  if (_testCloudinaryHandlers?.upload) {
    try {
      const res = await _testCloudinaryHandlers.upload({ buf, contentType, publicId, folder: cfg.folder });
      _lastCloudinaryError = null;
      return {
        url: optimizeCloudinaryUrl(res.secure_url || res.url),
        publicId: res.public_id || publicId,
        storage: 'cloudinary',
      };
    } catch (err) {
      throw formatCloudinaryAxiosError(err, 'upload');
    }
  }

  if (!cfg.enabled) {
    const err = new Error('Cloudinary is not configured');
    err.statusCode = 500;
    throw err;
  }

  const timestamp = Math.floor(Date.now() / 1000);
  const paramsToSign = { overwrite: 'false', public_id: publicId, timestamp };
  const signature = signCloudinaryParams(paramsToSign, cfg.apiSecret);
  const dataUri = `data:${contentType};base64,${buf.toString('base64')}`;

  const form = new FormData();
  form.append('file', dataUri);
  form.append('api_key', cfg.apiKey);
  form.append('timestamp', String(timestamp));
  form.append('public_id', publicId);
  form.append('overwrite', 'false');
  form.append('signature', signature);

  try {
    const res = await axios.post(
      `https://api.cloudinary.com/v1_1/${encodeURIComponent(cfg.cloudName)}/image/upload`,
      form,
      { timeout: 15000 }
    );
    const secureUrl = res.data?.secure_url;
    if (!secureUrl) throw new Error('Cloudinary upload succeeded without secure_url');
    _lastCloudinaryError = null;
    return {
      url: optimizeCloudinaryUrl(secureUrl),
      publicId: res.data.public_id || publicId,
      storage: 'cloudinary',
    };
  } catch (err) {
    throw formatCloudinaryAxiosError(err, 'upload');
  }
}

async function destroyOnCloudinary(publicId) {
  if (!publicId) return false;
  if (_testCloudinaryHandlers?.destroy) {
    await _testCloudinaryHandlers.destroy(publicId);
    return true;
  }
  const cfg = getCloudinaryConfig();
  if (!cfg.enabled) return false;

  const timestamp = Math.floor(Date.now() / 1000);
  const signature = signCloudinaryParams({ invalidate: 'true', public_id: publicId, timestamp }, cfg.apiSecret);
  const form = new FormData();
  form.append('public_id', publicId);
  form.append('invalidate', 'true');
  form.append('api_key', cfg.apiKey);
  form.append('timestamp', String(timestamp));
  form.append('signature', signature);

  try {
    await axios.post(
      `https://api.cloudinary.com/v1_1/${encodeURIComponent(cfg.cloudName)}/image/destroy`,
      form,
      { timeout: 10000 }
    );
    return true;
  } catch (err) {
    throw formatCloudinaryAxiosError(err, 'destroy');
  }
}

/**
 * Synchronous disk persistence helper (preserved for backward compatibility with unit tests).
 */
function persistImageIfBase64(imageVal, nameHint = 'product') {
  if (!isBase64Image(imageVal)) return imageVal;
  const parsed = parseBase64Image(imageVal, nameHint);
  if (!parsed) return imageVal;

  fs.mkdirSync(PRODUCT_IMG_DIR, { recursive: true });
  const fullPath = path.join(PRODUCT_IMG_DIR, parsed.filename);
  if (!fs.existsSync(fullPath)) {
    fs.writeFileSync(fullPath, parsed.buf);
  }
  const stat = fs.statSync(fullPath);
  if (!stat.size) throw new Error('Failed to verify written product image file');

  return `/assets/products/${parsed.filename}`;
}

/**
 * Persist a Buffer image into permanent MongoDB Atlas MediaAsset storage so images
 * survive Render ephemeral-disk redeploys and work identically across local & production.
 */
function extractCloudinaryPublicId(url) {
  const s = String(url || '').trim();
  if (!/res\.cloudinary\.com/i.test(s) || !s.includes('/image/upload/')) return '';
  const afterUpload = s.split('/image/upload/')[1] || '';
  const segments = afterUpload.split('/').filter(Boolean);
  // Skip transformation segments (e.g. f_auto,q_auto,w_900,c_limit) and version segment (v1234567890)
  const remaining = [];
  for (const seg of segments) {
    if (!remaining.length && (seg.includes(',') || /^[a-z]{1,3}_/.test(seg) || /^v\d+$/.test(seg))) {
      continue;
    }
    remaining.push(seg);
  }
  if (!remaining.length) return '';
  return remaining.join('/').replace(/\.[a-z0-9]+$/i, '');
}

async function persistImageBuffer(buf, filename, contentType) {
  if (!Buffer.isBuffer(buf) || !buf.length) {
    throw new Error('Invalid empty image buffer');
  }
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');

  if (mongoose.connection.readyState === 1) {
    // Content-hash deduplication: reuse existing MediaAsset if identical bytes were already uploaded
    const existingByHash = await MediaAsset.findOne({ sha256 }).select('filename').lean();
    if (existingByHash && existingByHash.filename) {
      return `/api/media/${existingByHash.filename}`;
    }

    await MediaAsset.findOneAndUpdate(
      { filename },
      {
        $setOnInsert: {
          filename,
          contentType,
          data: buf,
          size: buf.length,
          sha256,
        },
      },
      { upsert: true, returnDocument: 'after' }
    );
    return `/api/media/${filename}`;
  }

  fs.mkdirSync(PRODUCT_IMG_DIR, { recursive: true });
  const fullPath = path.join(PRODUCT_IMG_DIR, filename);
  if (!fs.existsSync(fullPath)) {
    fs.writeFileSync(fullPath, buf);
  }
  return `/assets/products/${filename}`;
}

function detectImageStorage(url) {
  const s = String(url || '').trim();
  if (!s) return '';
  if (/res\.cloudinary\.com/i.test(s)) return 'cloudinary';
  if (/^\/api\/media\//i.test(s)) return 'mongodb';
  if (/^\/?assets\//i.test(s)) return 'static';
  if (/^https?:\/\//i.test(s)) return 'external';
  return '';
}

/**
 * Primary permanent upload pipeline for Admin uploads:
 * 1. If Cloudinary credentials (or test mock) are configured -> signed Cloudinary upload with f_auto,q_auto.
 * 2. Otherwise -> permanent MongoDB Atlas MediaAsset storage (`/api/media/<filename>`).
 * Returns `{ url, publicId, storage }` with full magic-byte + size validation and content-hash deduplication.
 */
async function persistImageWithMeta(imageVal, nameHint = 'product') {
  const raw = String(imageVal || '').trim();
  if (!raw) return { url: '', publicId: '', storage: '' };
  if (!isBase64Image(raw)) {
    const storage = detectImageStorage(raw);
    const publicId = storage === 'mongodb'
      ? path.basename(raw)
      : (storage === 'cloudinary' ? extractCloudinaryPublicId(raw) : '');
    return { url: raw, publicId, storage };
  }

  const parsed = parseBase64Image(raw, nameHint);
  if (!parsed) {
    const err = new Error('Invalid image format');
    err.statusCode = 400;
    throw err;
  }

  const cfg = getCloudinaryConfig();
  if (cfg.enabled || _testCloudinaryHandlers?.upload) {
    try {
      return await uploadToCloudinary(parsed);
    } catch (cloudErr) {
      console.error(`[imageStorage] ${cloudErr.message}`);
      // Resilient fallback: persist permanently to MongoDB Atlas MediaAsset so valid admin
      // product saves NEVER fail due to upstream Cloudinary credential/network issues.
      if (mongoose.connection.readyState === 1) {
        const url = await persistImageBuffer(parsed.buf, parsed.filename, parsed.contentType);
        return {
          url,
          publicId: url.startsWith('/api/media/') ? path.basename(url) : parsed.filename,
          storage: url.startsWith('/api/media/') ? 'mongodb' : 'static',
          warning: `${cloudErr.message} Saved permanently to database storage instead.`,
        };
      }
      throw cloudErr;
    }
  }

  const url = await persistImageBuffer(parsed.buf, parsed.filename, parsed.contentType);
  return {
    url,
    publicId: url.startsWith('/api/media/') ? path.basename(url) : parsed.filename,
    storage: url.startsWith('/api/media/') ? 'mongodb' : 'static',
  };
}

async function persistImageToPermanentStore(imageVal, nameHint = 'product') {
  const res = await persistImageWithMeta(imageVal, nameHint);
  return res.url;
}

/**
 * Safely delete an old/replaced stored image ONLY when no other Product or Category references it.
 */
async function deleteStoredImageIfUnreferenced({ url = '', publicId = '', storage = '' } = {}) {
  const cleanUrl = String(url || '').trim();
  if (!cleanUrl && !publicId) return { deleted: false, reason: 'empty' };

  const effectiveStorage = storage || detectImageStorage(cleanUrl);
  if (effectiveStorage === 'static' || effectiveStorage === 'external' || !effectiveStorage) {
    return { deleted: false, reason: 'not_managed' };
  }

  if (mongoose.connection.readyState === 1 && cleanUrl) {
    const Product = require('../models/Product');
    const Category = require('../models/Category');
    const [prodRefs, catRefs] = await Promise.all([
      Product.countDocuments({ image: cleanUrl }),
      Category.countDocuments({ image: cleanUrl }),
    ]);
    if (prodRefs > 0 || catRefs > 0) {
      return { deleted: false, reason: 'still_referenced' };
    }
  }

  if (effectiveStorage === 'cloudinary' && publicId) {
    await destroyOnCloudinary(publicId);
    return { deleted: true, storage: 'cloudinary', publicId };
  }

  if (effectiveStorage === 'mongodb') {
    const filename = publicId || (cleanUrl.startsWith('/api/media/') ? path.basename(cleanUrl) : '');
    if (!filename) return { deleted: false, reason: 'no_filename' };
    if (mongoose.connection.readyState === 1) {
      const del = await MediaAsset.deleteOne({ filename });
      if (_onCacheEvict) _onCacheEvict(filename);
      return { deleted: del.deletedCount > 0, storage: 'mongodb', filename };
    }
  }

  return { deleted: false, reason: 'unsupported' };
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
  MAX_IMAGE_BYTES,
  CONTENT_TYPE_BY_EXT,
  cleanEnvValue,
  getCloudinaryConfig,
  getCloudinaryHealth,
  setCloudinaryHandlersForTest,
  registerMediaCacheEvictor,
  isBase64Image,
  isSafeImage,
  hasValidImageMagicBytes,
  persistImageIfBase64,
  persistImageBuffer,
  persistImageWithMeta,
  persistImageToPermanentStore,
  deleteStoredImageIfUnreferenced,
  sanitizeOrderItemImage,
};
