const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const Category = require('../models/Category');
const Product = require('../models/Product');
const { auth, isAdmin } = require('../middleware/auth');
const requireDb = require('../middleware/dbReady');
const { isSafeImage, persistImageWithMeta, deleteStoredImageIfUnreferenced } = require('../utils/imageStorage');
const { getCache, setCache, invalidateCache } = require('../utils/cache');

function escapeRegex(str) {
  return String(str).replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
}

function enrichCategory(cat, productCount = 0) {
  return {
    ...cat,
    slug: cat.slug || Category.slugify(cat.name),
    displayHeading: cat.displayHeading || '',
    seoTitle: cat.seoTitle || '',
    seoDescription: cat.seoDescription || '',
    introText: cat.introText || '',
    productCount,
  };
}

async function computeCategoryProductCounts(categories) {
  const countsById = new Map();
  const idByLowerName = new Map();
  for (const c of categories) {
    const idStr = String(c._id);
    countsById.set(idStr, 0);
    idByLowerName.set(String(c.name || '').toLowerCase(), idStr);
  }

  const activeProducts = await Product.find({ active: { $ne: false } })
    .select('category categories categoryNames')
    .lean();

  for (const p of activeProducts) {
    const matchedIds = new Set();
    if (Array.isArray(p.categories)) {
      for (const cid of p.categories) {
        const key = String(cid);
        if (countsById.has(key)) matchedIds.add(key);
      }
    }
    if (Array.isArray(p.categoryNames)) {
      for (const cname of p.categoryNames) {
        const idStr = idByLowerName.get(String(cname || '').toLowerCase());
        if (idStr) matchedIds.add(idStr);
      }
    }
    if (p.category) {
      const idStr = idByLowerName.get(String(p.category).toLowerCase());
      if (idStr) matchedIds.add(idStr);
    }
    for (const idStr of matchedIds) {
      countsById.set(idStr, (countsById.get(idStr) || 0) + 1);
    }
  }
  return countsById;
}

router.get('/', requireDb, async (req, res) => {
  try {
    const cached = getCache('categories:all');
    if (cached) {
      res.set('Cache-Control', 'public, max-age=60');
      res.set('X-Cache', 'HIT');
      return res.json(cached);
    }
    const rawCategories = await Category.find({}).sort({ createdAt: 1 }).lean();
    const countsById = await computeCategoryProductCounts(rawCategories);
    const categories = rawCategories.map(c => enrichCategory(c, countsById.get(String(c._id)) || 0));
    const payload = { categories };
    setCache('categories:all', payload, 60000);
    res.set('Cache-Control', 'public, max-age=60');
    res.set('X-Cache', 'MISS');
    res.json(payload);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/:slugOrId', requireDb, async (req, res) => {
  try {
    const param = String(req.params.slugOrId || '').trim();
    if (!param) return res.status(404).json({ error: 'Category not found' });

    const cacheKey = `categories:item:${param.toLowerCase()}`;
    const cached = getCache(cacheKey);
    if (cached) {
      res.set('Cache-Control', 'public, max-age=60');
      res.set('X-Cache', 'HIT');
      return res.json(cached);
    }

    const slugCandidate = Category.slugify(param);
    let cat = null;
    if (mongoose.Types.ObjectId.isValid(param)) {
      cat = await Category.findById(param).lean();
    }
    if (!cat) {
      cat = await Category.findOne({
        $or: [
          { slug: slugCandidate },
          { name: new RegExp(`^${escapeRegex(param)}$`, 'i') },
        ],
      }).lean();
    }
    if (!cat) {
      // Fallback for legacy categories that may not yet have slug persisted
      const allCats = await Category.find({}).lean();
      cat = allCats.find(c => Category.slugify(c.name) === slugCandidate) || null;
    }
    if (!cat) return res.status(404).json({ error: 'Category not found' });

    const nameRegex = new RegExp(`^${escapeRegex(cat.name)}$`, 'i');
    const productCount = await Product.countDocuments({
      active: { $ne: false },
      $or: [
        { categories: cat._id },
        { categoryNames: nameRegex },
        { category: nameRegex },
      ],
    });

    const payload = { success: true, category: enrichCategory(cat, productCount) };
    setCache(cacheKey, payload, 60000);
    res.set('Cache-Control', 'public, max-age=60');
    res.set('X-Cache', 'MISS');
    res.json(payload);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/', auth, isAdmin, async (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    if (!name) {
      return res.status(400).json({ error: 'Category name is required' });
    }
    if (req.body.image && !isSafeImage(req.body.image)) {
      return res.status(400).json({ error: 'Invalid category image URL or data format' });
    }
    const slug = Category.slugify(req.body.slug || name);
    const existing = await Category.findOne({
      $or: [
        { name: new RegExp(`^${escapeRegex(name)}$`, 'i') },
        ...(slug ? [{ slug }] : []),
      ],
    }).lean();
    if (existing) {
      return res.status(409).json({ error: `Category "${existing.name}" already exists` });
    }
    const storedMedia = req.body.image ? await persistImageWithMeta(req.body.image, name) : { url: '', publicId: '', storage: '' };
    const category = await Category.create({
      name,
      slug,
      displayHeading: req.body.displayHeading ? String(req.body.displayHeading).trim() : '',
      seoTitle: req.body.seoTitle ? String(req.body.seoTitle).trim() : '',
      seoDescription: req.body.seoDescription ? String(req.body.seoDescription).trim() : '',
      introText: req.body.introText ? String(req.body.introText).trim() : '',
      emoji: req.body.emoji || '📦',
      image: storedMedia.url,
      imagePublicId: storedMedia.publicId,
      imageStorage: storedMedia.storage,
    });
    invalidateCache('categories');
    invalidateCache('products');
    invalidateCache('seo');
    res.status(201).json({ category });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

router.put('/:id', auth, isAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ error: 'Category not found' });
    }
    const existing = await Category.findById(req.params.id).lean();
    if (!existing) return res.status(404).json({ error: 'Category not found' });

    const updates = {};
    if (req.body.name !== undefined) {
      const trimmed = String(req.body.name).trim();
      if (!trimmed) return res.status(400).json({ error: 'Category name cannot be empty' });
      updates.name = trimmed;
      if (req.body.slug === undefined) {
        updates.slug = Category.slugify(trimmed);
      }
    }
    if (req.body.slug !== undefined) {
      const cleanSlug = Category.slugify(req.body.slug);
      if (!cleanSlug) return res.status(400).json({ error: 'Valid category slug is required' });
      const slugClash = await Category.findOne({ slug: cleanSlug, _id: { $ne: req.params.id } }).lean();
      if (slugClash) return res.status(409).json({ error: `Category slug "${cleanSlug}" is already in use` });
      updates.slug = cleanSlug;
    }
    if (req.body.displayHeading !== undefined) updates.displayHeading = String(req.body.displayHeading || '').trim();
    if (req.body.seoTitle !== undefined) updates.seoTitle = String(req.body.seoTitle || '').trim();
    if (req.body.seoDescription !== undefined) updates.seoDescription = String(req.body.seoDescription || '').trim();
    if (req.body.introText !== undefined) updates.introText = String(req.body.introText || '').trim();
    if (req.body.emoji !== undefined) updates.emoji = req.body.emoji;
    if (req.body.image !== undefined) {
      const incomingImage = String(req.body.image || '').trim();
      if (incomingImage && !isSafeImage(incomingImage)) {
        return res.status(400).json({ error: 'Invalid category image URL or data format' });
      }
      if (incomingImage !== String(existing.image || '').trim()) {
        const storedMedia = incomingImage ? await persistImageWithMeta(incomingImage, req.body.name || req.params.id) : { url: '', publicId: '', storage: '' };
        updates.image = storedMedia.url;
        updates.imagePublicId = storedMedia.publicId;
        updates.imageStorage = storedMedia.storage;
      }
    }
    const category = await Category.findByIdAndUpdate(req.params.id, updates, { returnDocument: 'after', runValidators: true });
    if (!category) return res.status(404).json({ error: 'Category not found' });
    if (updates.image !== undefined && existing.image && existing.image !== updates.image) {
      try {
        await deleteStoredImageIfUnreferenced({
          url: existing.image,
          publicId: existing.imagePublicId,
          storage: existing.imageStorage,
        });
      } catch (cleanupErr) {
        console.error('Old category image cleanup error:', cleanupErr.message);
      }
    }

    // If category name changed, keep denormalized product category fields in sync
    if (updates.name && updates.name !== existing.name) {
      const affected = await Product.find({
        $or: [
          { categories: category._id },
          { category: existing.name },
          { categoryNames: existing.name },
        ],
      });
      for (const prod of affected) {
        const nextNames = Array.isArray(prod.categoryNames) && prod.categoryNames.length
          ? prod.categoryNames.map(n => (n === existing.name ? updates.name : n))
          : [updates.name];
        prod.categoryNames = [...new Set(nextNames)];
        if (prod.category === existing.name) prod.category = updates.name;
        await prod.save();
      }
    }

    invalidateCache('categories');
    invalidateCache('products');
    invalidateCache('seo');
    res.json({ category });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

router.delete('/:id', auth, isAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ error: 'Category not found' });
    }
    const deleted = await Category.findByIdAndDelete(req.params.id);
    if (!deleted) return res.status(404).json({ error: 'Category not found' });
    if (deleted.image) {
      try {
        await deleteStoredImageIfUnreferenced({
          url: deleted.image,
          publicId: deleted.imagePublicId,
          storage: deleted.imageStorage,
        });
      } catch (cleanupErr) {
        console.error('Deleted category image cleanup error:', cleanupErr.message);
      }
    }

    // Cleanly detach deleted category from any multi-category products without deleting the products
    const affected = await Product.find({
      $or: [{ categories: deleted._id }, { categoryNames: deleted.name }],
    });
    for (const prod of affected) {
      prod.categories = (prod.categories || []).filter(cid => String(cid) !== String(deleted._id));
      prod.categoryNames = (prod.categoryNames || []).filter(n => n !== deleted.name);
      if (prod.category === deleted.name && prod.categoryNames.length > 0) {
        prod.category = prod.categoryNames[0];
      }
      await prod.save();
    }

    invalidateCache('categories');
    invalidateCache('products');
    invalidateCache('seo');
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
