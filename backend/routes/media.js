const express = require('express');
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const MediaAsset = require('../models/MediaAsset');
const { auth, isAdmin } = require('../middleware/auth');
const {
  PRODUCT_IMG_DIR,
  isSafeImage,
  persistImageWithMeta,
  deleteStoredImageIfUnreferenced,
  registerMediaCacheEvictor,
} = require('../utils/imageStorage');

const router = express.Router();

// Bounded in-memory LRU cache for fast (<1ms) media serving without hitting MongoDB repeatedly
const MEDIA_CACHE_MAX = 64;
const _mediaCache = new Map();

const MIME_BY_EXT = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

function cacheMedia(filename, entry) {
  if (_mediaCache.has(filename)) _mediaCache.delete(filename);
  _mediaCache.set(filename, entry);
  if (_mediaCache.size > MEDIA_CACHE_MAX) {
    const oldest = _mediaCache.keys().next().value;
    _mediaCache.delete(oldest);
  }
}

function getCachedMedia(filename) {
  const hit = _mediaCache.get(filename);
  if (!hit) return null;
  _mediaCache.delete(filename);
  _mediaCache.set(filename, hit);
  return hit;
}

function evictMediaCache(filename) {
  if (filename) _mediaCache.delete(String(filename).trim());
}
registerMediaCacheEvictor(evictMediaCache);

async function serveMediaFilename(filename, req, res) {
  const clean = String(filename || '').trim();
  if (!clean || !/^[a-z0-9._-]+$/i.test(clean) || clean.includes('..')) {
    return res.status(400).json({ success: false, message: 'Invalid media filename' });
  }

  let entry = getCachedMedia(clean);

  // 1. Check MongoDB Atlas persistent MediaAsset store first
  if (!entry && mongoose.connection.readyState === 1) {
    try {
      const doc = await MediaAsset.findOne({ filename: clean }).lean();
      if (doc && doc.data) {
        const buf = Buffer.isBuffer(doc.data) ? doc.data : Buffer.from(doc.data.buffer || doc.data);
        entry = {
          contentType: doc.contentType || 'application/octet-stream',
          data: buf,
          etag: `"${doc.sha256 || clean}"`,
        };
        cacheMedia(clean, entry);
      }
    } catch (err) {
      console.error('MediaAsset lookup error:', err.message);
    }
  }

  // 2. Fallback to local committed asset directory (frontend/assets/products/)
  if (!entry) {
    const diskPath = path.join(PRODUCT_IMG_DIR, clean);
    if (fs.existsSync(diskPath)) {
      const ext = path.extname(clean).toLowerCase();
      const buf = fs.readFileSync(diskPath);
      entry = {
        contentType: MIME_BY_EXT[ext] || 'application/octet-stream',
        data: buf,
        etag: `"disk-${clean}-${buf.length}"`,
      };
      cacheMedia(clean, entry);
    }
  }

  if (!entry) {
    return res.status(404).json({ success: false, message: 'Image not found' });
  }

  if (req.headers['if-none-match'] === entry.etag) {
    return res.status(304).end();
  }

  res.set('Content-Type', entry.contentType);
  res.set('Content-Length', String(entry.data.length));
  res.set('ETag', entry.etag);
  res.set('Cache-Control', 'public, max-age=31536000, immutable');
  return res.send(entry.data);
}

// ── ADMIN IMAGE UPLOAD (Cloudinary if configured, else MongoDB Atlas MediaAsset) ─
router.post('/upload', auth, isAdmin, async (req, res) => {
  try {
    const { image, nameHint } = req.body || {};
    if (!image || typeof image !== 'string') {
      return res.status(400).json({ success: false, message: 'Image data is required' });
    }
    if (!isSafeImage(image)) {
      return res.status(400).json({ success: false, message: 'Invalid image URL or data format' });
    }
    const stored = await persistImageWithMeta(image, nameHint || 'product');
    return res.status(201).json({
      success: true,
      url: stored.url,
      publicId: stored.publicId,
      storage: stored.storage,
      ...(stored.warning ? { warning: stored.warning } : {}),
    });
  } catch (err) {
    return res.status(err.statusCode || 400).json({ success: false, message: err.message });
  }
});

// ── ADMIN IMAGE DELETE (blocks deletion if still referenced by a product/category) ─
router.delete('/:filename', auth, isAdmin, async (req, res) => {
  try {
    const clean = String(req.params.filename || '').trim();
    if (!clean || !/^[a-z0-9._-]+$/i.test(clean) || clean.includes('..')) {
      return res.status(400).json({ success: false, message: 'Invalid media filename' });
    }
    const result = await deleteStoredImageIfUnreferenced({
      url: `/api/media/${clean}`,
      publicId: clean,
      storage: 'mongodb',
    });
    if (!result.deleted && result.reason === 'still_referenced') {
      return res.status(409).json({ success: false, message: 'Image is still in use by an active product or category' });
    }
    if (!result.deleted) {
      return res.status(404).json({ success: false, message: 'Image not found' });
    }
    return res.json({ success: true, deleted: true, filename: clean });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

router.get('/:filename', (req, res) => serveMediaFilename(req.params.filename, req, res));

module.exports = {
  mediaRouter: router,
  serveMediaFilename,
  evictMediaCache,
};
