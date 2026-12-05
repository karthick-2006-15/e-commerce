// routes/products.js — MongoDB version with short-TTL caching, pagination & static image storage
const express = require('express');
const router  = express.Router();
const mongoose = require('mongoose');
const Product = require('../models/Product');
const { auth, isAdmin } = require('../middleware/auth');
const requireDb = require('../middleware/dbReady');
const { isSafeImage, persistImageIfBase64 } = require('../utils/imageStorage');
const { getCache, setCache, invalidateCache } = require('../utils/cache');

// ── GET ALL PRODUCTS (Cached + Paginated) ────────────────────
router.get('/', requireDb, async (req, res) => {
  try {
    const { category, minPrice, maxPrice, sortBy, includeInactive } = req.query;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 100));
    const skip = (page - 1) * limit;

    const cacheKey = `products:${JSON.stringify({ category: category || '', minPrice: minPrice || '', maxPrice: maxPrice || '', sortBy: sortBy || '', includeInactive: includeInactive || '', page, limit })}`;
    const cached = getCache(cacheKey);
    if (cached) {
      res.set('Cache-Control', 'public, max-age=30');
      res.set('X-Cache', 'HIT');
      return res.json(cached);
    }

    const filter = {};
    if (includeInactive !== 'true') {
      filter.active = { $ne: false };
    }
    if (category) {
      const escaped = String(category).replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
      filter.category = { $regex: new RegExp(escaped, 'i') };
    }
    if (minPrice || maxPrice) {
      filter.price = {};
      if (minPrice) filter.price.$gte = parseInt(minPrice, 10);
      if (maxPrice) filter.price.$lte = parseInt(maxPrice, 10);
    }
    let sort = { createdAt: -1 };
    if (sortBy === 'price_asc')  sort = { price:  1 };
    if (sortBy === 'price_desc') sort = { price: -1 };
    if (sortBy === 'rating')     sort = { rating: -1 };

    const [products, total] = await Promise.all([
      Product.find(filter).sort(sort).skip(skip).limit(limit).lean(),
      Product.countDocuments(filter),
    ]);

    const payload = {
      success: true,
      count: products.length,
      pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
      products,
    };
    setCache(cacheKey, payload, 30000);
    res.set('Cache-Control', 'public, max-age=30');
    res.set('X-Cache', 'MISS');
    res.json(payload);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── GET SINGLE PRODUCT ───────────────────────────────────────
router.get('/:id', requireDb, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }
    const cacheKey = `products:id:${req.params.id}`;
    const cached = getCache(cacheKey);
    if (cached) {
      res.set('Cache-Control', 'public, max-age=30');
      res.set('X-Cache', 'HIT');
      return res.json(cached);
    }

    const product = await Product.findById(req.params.id).lean();
    if (!product) return res.status(404).json({ success: false, message: 'Product not found' });
    const payload = { success: true, product };
    setCache(cacheKey, payload, 30000);
    res.set('Cache-Control', 'public, max-age=30');
    res.set('X-Cache', 'MISS');
    res.json(payload);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── ADD PRODUCT ──────────────────────────────────────────────
router.post('/', auth, isAdmin, async (req, res) => {
  try {
    const { name, category, price, pricePerKg, oldPrice, weight, badge, rating, emoji, image, desc, description, ingredients, tags, stock, active } = req.body;
    const parsedPrice = parseFloat(pricePerKg ?? price);
    if (!name || !String(name).trim() || Number.isNaN(parsedPrice) || parsedPrice <= 0) {
      return res.status(400).json({ success: false, message: 'Valid name and positive price are required' });
    }
    const parsedStock = stock !== undefined ? parseInt(stock, 10) : 100;
    if (Number.isNaN(parsedStock) || parsedStock < 0) {
      return res.status(400).json({ success: false, message: 'Stock must be a non-negative integer' });
    }
    if (!isSafeImage(image)) {
      return res.status(400).json({ success: false, message: 'Invalid image URL or data format' });
    }

    const storedImage = image ? persistImageIfBase64(image, name) : '';

    const product = await Product.create({
      name:        String(name).trim(),
      category:    category    || 'General',
      price:       parsedPrice,
      pricePerKg:  parsedPrice,
      oldPrice:    parseFloat(oldPrice) || 0,
      weight:      weight      || '',
      badge:       badge       || '',
      rating:      parseFloat(rating)   || 4.5,
      emoji:       emoji       || '🍰',
      image:       storedImage,
      description: desc || description || '',
      ingredients: ingredients || '',
      tags:        tags        || [],
      stock:       parsedStock,
      active:      active !== undefined ? Boolean(active) : true,
      reviews:     0,
    });
    invalidateCache('products');
    res.status(201).json({ success: true, product });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── UPDATE PRODUCT ───────────────────────────────────────────
router.put('/:id', auth, isAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }
    const { name, category, price, pricePerKg, oldPrice, weight, badge, rating, emoji, image, desc, description, ingredients, tags, stock, active } = req.body;
    const parsedPrice = (pricePerKg ?? price) !== undefined ? parseFloat(pricePerKg ?? price) : undefined;
    if (parsedPrice !== undefined && (Number.isNaN(parsedPrice) || parsedPrice <= 0)) {
      return res.status(400).json({ success: false, message: 'Price must be a positive number' });
    }
    const parsedStock = stock !== undefined ? parseInt(stock, 10) : undefined;
    if (parsedStock !== undefined && (Number.isNaN(parsedStock) || parsedStock < 0)) {
      return res.status(400).json({ success: false, message: 'Stock must be a non-negative integer' });
    }
    if (image !== undefined && !isSafeImage(image)) {
      return res.status(400).json({ success: false, message: 'Invalid image URL or data format' });
    }

    const storedImage = image !== undefined ? (image ? persistImageIfBase64(image, name || req.params.id) : '') : undefined;

    const updated = await Product.findByIdAndUpdate(
      req.params.id,
      {
        ...(name        && { name: String(name).trim() }),
        ...(category    && { category }),
        ...(parsedPrice !== undefined && { price: parsedPrice, pricePerKg: parsedPrice }),
        ...(oldPrice !== undefined && { oldPrice: parseFloat(oldPrice) || 0 }),
        ...(weight      !== undefined && { weight }),
        ...(badge       !== undefined && { badge }),
        ...(rating      !== undefined && { rating: parseFloat(rating) }),
        ...(emoji       && { emoji }),
        ...(storedImage !== undefined && { image: storedImage }),
        ...((desc !== undefined || description !== undefined) && { description: desc ?? description }),
        ...(ingredients !== undefined && { ingredients }),
        ...(tags        !== undefined && { tags }),
        ...(parsedStock !== undefined && { stock: parsedStock }),
        ...(active      !== undefined && { active: Boolean(active) }),
      },
      { returnDocument: 'after' }
    );
    if (!updated) return res.status(404).json({ success: false, message: 'Product not found' });
    invalidateCache('products');
    res.json({ success: true, product: updated });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── DELETE PRODUCT ───────────────────────────────────────────
router.delete('/:id', auth, isAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }
    const deleted = await Product.findByIdAndDelete(req.params.id);
    if (!deleted) return res.status(404).json({ success: false, message: 'Product not found' });
    invalidateCache('products');
    res.json({ success: true, message: 'Product deleted' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
