// routes/products.js — MongoDB version with multi-category support, short-TTL caching, pagination & static image storage
const express = require('express');
const router  = express.Router();
const mongoose = require('mongoose');
const Product = require('../models/Product');
const Category = require('../models/Category');
const { auth, optionalAuth, isAdmin } = require('../middleware/auth');
const requireDb = require('../middleware/dbReady');
const { isBase64Image, isSafeImage, persistImageWithMeta, deleteStoredImageIfUnreferenced } = require('../utils/imageStorage');
const { getCache, setCache, invalidateCache } = require('../utils/cache');

function escapeRegex(str) {
  return String(str).replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
}

function normalizeProductResponse(p, catMapById = new Map()) {
  const rawIds = Array.isArray(p.categories) ? p.categories.map(id => String(id)) : [];
  const namesFromIds = rawIds.map(id => catMapById.get(id)?.name).filter(Boolean);
  let categoryNames = namesFromIds.length
    ? [...new Set(namesFromIds)]
    : (Array.isArray(p.categoryNames) && p.categoryNames.length ? [...new Set(p.categoryNames)] : (p.category ? [p.category] : []));
  if (p.category && !categoryNames.some(n => n.toLowerCase() === p.category.toLowerCase()) && rawIds.length === 0) {
    categoryNames = [p.category, ...categoryNames];
  }
  const categoryDetails = rawIds
    .map(id => catMapById.get(id))
    .filter(Boolean)
    .map(c => ({ _id: c._id, name: c.name, slug: c.slug || Category.slugify(c.name) }));

  return {
    ...p,
    slug: p.slug || Product.slugify(p.name),
    seoTitle: p.seoTitle || '',
    seoDescription: p.seoDescription || '',
    imageAlt: p.imageAlt || '',
    seoContent: p.seoContent || '',
    category: p.category || categoryNames[0] || 'General',
    categories: rawIds,
    categoryNames,
    categoryDetails,
  };
}

async function resolveCategoryQuery(categoryParam) {
  const trimmed = String(categoryParam || '').trim();
  if (!trimmed) return null;
  if (mongoose.Types.ObjectId.isValid(trimmed)) {
    const byId = await Category.findById(trimmed).lean();
    if (byId) return byId;
  }
  const slugCandidate = Category.slugify(trimmed);
  const bySlugOrName = await Category.findOne({
    $or: [
      { slug: slugCandidate },
      { name: new RegExp(`^${escapeRegex(trimmed)}$`, 'i') },
    ],
  }).lean();
  if (bySlugOrName) return bySlugOrName;
  const allCats = await Category.find({}).lean();
  return allCats.find(c => Category.slugify(c.name) === slugCandidate) || null;
}

/**
 * Validates and resolves product category assignments for POST/PUT.
 * - When `categories` array is supplied, EVERY ID must be a valid existing Category ObjectId.
 * - When only legacy `category` string is supplied, resolves matching Category doc if present.
 */
async function resolveCategoriesForWrite({ categories, category }, isUpdate = false) {
  if (categories !== undefined) {
    if (!Array.isArray(categories) || categories.length === 0) {
      return { error: 'At least one category must be selected' };
    }
    const uniqueIds = [...new Set(categories.map(id => String(id || '').trim()).filter(Boolean))];
    if (uniqueIds.length === 0) {
      return { error: 'At least one valid category ID is required' };
    }
    const invalidFormat = uniqueIds.filter(id => !mongoose.Types.ObjectId.isValid(id));
    if (invalidFormat.length > 0) {
      return { error: `Invalid category ID(s): ${invalidFormat.join(', ')}` };
    }
    const foundDocs = await Category.find({ _id: { $in: uniqueIds } }).lean();
    if (foundDocs.length !== uniqueIds.length) {
      const foundSet = new Set(foundDocs.map(d => String(d._id)));
      const missing = uniqueIds.filter(id => !foundSet.has(id));
      return { error: `Category ID(s) not found: ${missing.join(', ')}` };
    }
    const byId = new Map(foundDocs.map(d => [String(d._id), d]));
    const orderedDocs = uniqueIds.map(id => byId.get(id));
    return {
      categories: orderedDocs.map(d => d._id),
      categoryNames: orderedDocs.map(d => d.name),
      category: orderedDocs[0].name,
    };
  }

  if (category !== undefined) {
    const trimmed = String(category || '').trim();
    if (!trimmed) {
      if (isUpdate) return {};
      return { categories: [], categoryNames: ['General'], category: 'General' };
    }
    const matched = await resolveCategoryQuery(trimmed);
    if (matched) {
      return {
        categories: [matched._id],
        categoryNames: [matched.name],
        category: matched.name,
      };
    }
    return {
      categories: [],
      categoryNames: [trimmed],
      category: trimmed,
    };
  }

  if (isUpdate) return {};
  return { categories: [], categoryNames: ['General'], category: 'General' };
}

// ── GET ALL PRODUCTS (Cached + Paginated + Multi-Category) ───
router.get('/', optionalAuth, requireDb, async (req, res) => {
  try {
    const { category, search, minPrice, maxPrice, sortBy, includeInactive } = req.query;
    const allowInactive = includeInactive === 'true' && req.user?.role === 'admin';
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 100));
    const skip = (page - 1) * limit;

    const cacheKey = `products:${JSON.stringify({
      category: category || '',
      search: search || '',
      minPrice: minPrice || '',
      maxPrice: maxPrice || '',
      sortBy: sortBy || '',
      includeInactive: allowInactive ? 'true' : '',
      page,
      limit,
    })}`;
    const cached = getCache(cacheKey);
    if (cached) {
      res.set('Cache-Control', 'public, max-age=30');
      res.set('X-Cache', 'HIT');
      return res.json(cached);
    }

    const andClauses = [];
    if (!allowInactive) {
      andClauses.push({ active: { $ne: false } });
    }

    let matchedCategory = null;
    if (category) {
      matchedCategory = await resolveCategoryQuery(category);
      if (matchedCategory) {
        const exactNameRegex = new RegExp(`^${escapeRegex(matchedCategory.name)}$`, 'i');
        andClauses.push({
          $or: [
            { categories: matchedCategory._id },
            { categoryNames: exactNameRegex },
            { category: exactNameRegex },
          ],
        });
      } else {
        const escaped = escapeRegex(category);
        const partialRegex = new RegExp(escaped, 'i');
        andClauses.push({
          $or: [
            { categoryNames: partialRegex },
            { category: partialRegex },
          ],
        });
      }
    }

    if (search && String(search).trim()) {
      const searchRegex = new RegExp(escapeRegex(String(search).trim()), 'i');
      andClauses.push({
        $or: [
          { name: searchRegex },
          { category: searchRegex },
          { categoryNames: searchRegex },
          { description: searchRegex },
          { tags: searchRegex },
        ],
      });
    }

    if (minPrice || maxPrice) {
      const priceFilter = {};
      if (minPrice) priceFilter.$gte = parseInt(minPrice, 10);
      if (maxPrice) priceFilter.$lte = parseInt(maxPrice, 10);
      andClauses.push({ price: priceFilter });
    }

    const filter = andClauses.length === 0 ? {} : (andClauses.length === 1 ? andClauses[0] : { $and: andClauses });

    let sort = { createdAt: -1 };
    if (sortBy === 'price_asc')  sort = { price:  1 };
    if (sortBy === 'price_desc') sort = { price: -1 };
    if (sortBy === 'rating')     sort = { rating: -1 };
    if (sortBy === 'popular')    sort = { reviews: -1, rating: -1 };

    const [rawProducts, total, allCats] = await Promise.all([
      Product.find(filter).sort(sort).skip(skip).limit(limit).lean(),
      Product.countDocuments(filter),
      Category.find({}).select('name slug displayHeading seoTitle seoDescription').lean(),
    ]);

    const catMapById = new Map(allCats.map(c => [String(c._id), c]));
    const products = rawProducts.map(p => normalizeProductResponse(p, catMapById));

    const payload = {
      success: true,
      count: products.length,
      pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
      ...(matchedCategory ? {
        categoryMeta: {
          _id: matchedCategory._id,
          name: matchedCategory.name,
          slug: matchedCategory.slug || Category.slugify(matchedCategory.name),
          displayHeading: matchedCategory.displayHeading || '',
          seoTitle: matchedCategory.seoTitle || '',
          seoDescription: matchedCategory.seoDescription || '',
        },
      } : {}),
      products,
    };
    setCache(cacheKey, payload, 30000);
    res.set('Cache-Control', 'public, max-age=30');
    res.set('X-Cache', 'MISS');
    res.json(payload);
  } catch (err) {
    res.status(err.statusCode || 500).json({ success: false, message: err.message });
  }
});

// ── GET SINGLE PRODUCT (by ObjectId or SEO slug) ─────────────
router.get('/:id', requireDb, async (req, res) => {
  try {
    const param = String(req.params.id || '').trim();
    if (!param) return res.status(404).json({ success: false, message: 'Product not found' });

    const cacheKey = `products:id:${param.toLowerCase()}`;
    const cached = getCache(cacheKey);
    if (cached) {
      res.set('Cache-Control', 'public, max-age=30');
      res.set('X-Cache', 'HIT');
      return res.json(cached);
    }

    let rawProduct = null;
    if (mongoose.Types.ObjectId.isValid(param)) {
      rawProduct = await Product.findById(param).lean();
    }
    if (!rawProduct) {
      const slugCandidate = Product.slugify(param);
      if (slugCandidate) {
        rawProduct = await Product.findOne({ slug: slugCandidate }).lean();
        if (!rawProduct) {
          const allProds = await Product.find({}).select('name slug').lean();
          const matched = allProds.find(p => Product.slugify(p.name) === slugCandidate);
          if (matched) rawProduct = await Product.findById(matched._id).lean();
        }
      }
    }
    if (!rawProduct) return res.status(404).json({ success: false, message: 'Product not found' });
    const allCats = Array.isArray(rawProduct.categories) && rawProduct.categories.length
      ? await Category.find({ _id: { $in: rawProduct.categories } }).select('name slug').lean()
      : [];
    const catMapById = new Map(allCats.map(c => [String(c._id), c]));
    const product = normalizeProductResponse(rawProduct, catMapById);

    const payload = { success: true, product };
    setCache(cacheKey, payload, 30000);
    res.set('Cache-Control', 'public, max-age=30');
    res.set('X-Cache', 'MISS');
    res.json(payload);
  } catch (err) {
    res.status(err.statusCode || 500).json({ success: false, message: err.message });
  }
});

async function resolveUniqueProductSlug(rawSlug, productName, excludeId = null) {
  const isCustom = Boolean(rawSlug && String(rawSlug).trim());
  const baseSlug = Product.slugify(isCustom ? rawSlug : productName);
  if (!baseSlug) return { error: 'Valid URL slug could not be generated from product name' };

  const clashQuery = excludeId
    ? { slug: baseSlug, _id: { $ne: excludeId } }
    : { slug: baseSlug };
  const clash = await Product.findOne(clashQuery).select('_id').lean();
  if (!clash) return { slug: baseSlug };
  if (isCustom) {
    return { error: `Product slug "${baseSlug}" is already in use. Please choose a unique slug.`, statusCode: 409 };
  }
  for (let i = 2; i <= 50; i++) {
    const candidate = `${baseSlug}-${i}`;
    const q = excludeId ? { slug: candidate, _id: { $ne: excludeId } } : { slug: candidate };
    if (!(await Product.findOne(q).select('_id').lean())) {
      return { slug: candidate };
    }
  }
  return { slug: `${baseSlug}-${Date.now().toString(36)}` };
}

// ── ADD PRODUCT ──────────────────────────────────────────────
router.post('/', auth, isAdmin, async (req, res) => {
  try {
    const { name, slug, seoTitle, seoDescription, imageAlt, seoContent, category, categories, price, pricePerKg, oldPrice, weight, badge, rating, emoji, image, desc, description, ingredients, tags, stock, active } = req.body;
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

    const catResolution = await resolveCategoriesForWrite({ categories, category }, false);
    if (catResolution.error) {
      return res.status(400).json({ success: false, message: catResolution.error });
    }

    const slugRes = await resolveUniqueProductSlug(slug, name, null);
    if (slugRes.error) {
      return res.status(slugRes.statusCode || 400).json({ success: false, message: slugRes.error });
    }

    const uploadedNewImage = Boolean(image && isBase64Image(image));
    const storedMedia = image ? await persistImageWithMeta(image, name) : { url: '', publicId: '', storage: '' };

    let created;
    try {
      created = await Product.create({
        name:          String(name).trim(),
        slug:          slugRes.slug,
        seoTitle:      seoTitle ? String(seoTitle).trim() : '',
        seoDescription:seoDescription ? String(seoDescription).trim() : '',
        imageAlt:      imageAlt ? String(imageAlt).trim() : '',
        seoContent:    seoContent ? String(seoContent).trim() : '',
        category:      catResolution.category,
        categories:    catResolution.categories,
        categoryNames: catResolution.categoryNames,
        price:         parsedPrice,
        pricePerKg:    parsedPrice,
        oldPrice:      parseFloat(oldPrice) || 0,
        weight:        weight      || '',
        badge:         badge       || '',
        rating:        parseFloat(rating)   || 4.5,
        emoji:         emoji       || '🍰',
        image:         storedMedia.url,
        imagePublicId: storedMedia.publicId,
        imageStorage:  storedMedia.storage,
        description:   desc || description || '',
        ingredients:   ingredients || '',
        tags:          tags        || [],
        stock:         parsedStock,
        active:        active !== undefined ? Boolean(active) : true,
        reviews:       0,
      });
    } catch (createErr) {
      // Prevent orphan/duplicate image uploads if product creation fails after image upload
      if (uploadedNewImage && storedMedia.url) {
        try { await deleteStoredImageIfUnreferenced(storedMedia); } catch {}
      }
      throw createErr;
    }
    invalidateCache('products');
    invalidateCache('categories');
    invalidateCache('seo');
    res.status(201).json({
      success: true,
      product: created,
      ...(storedMedia.warning ? { imageStorageWarning: storedMedia.warning } : {}),
    });
  } catch (err) {
    res.status(err.statusCode || 500).json({ success: false, message: err.message });
  }
});

// ── UPDATE PRODUCT ───────────────────────────────────────────
router.put('/:id', auth, isAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }
    const { name, slug, seoTitle, seoDescription, imageAlt, seoContent, category, categories, price, pricePerKg, oldPrice, weight, badge, rating, emoji, image, desc, description, ingredients, tags, stock, active } = req.body;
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

    const catResolution = await resolveCategoriesForWrite({ categories, category }, true);
    if (catResolution.error) {
      return res.status(400).json({ success: false, message: catResolution.error });
    }

    let resolvedSlug;
    if (slug !== undefined && String(slug).trim()) {
      const slugRes = await resolveUniqueProductSlug(slug, name || '', req.params.id);
      if (slugRes.error) {
        return res.status(slugRes.statusCode || 400).json({ success: false, message: slugRes.error });
      }
      resolvedSlug = slugRes.slug;
    }

    const previousProduct = await Product.findById(req.params.id).select('image imagePublicId imageStorage').lean();
    if (!previousProduct) return res.status(404).json({ success: false, message: 'Product not found' });

    const incomingImage = image !== undefined ? String(image || '').trim() : undefined;
    const isUnchangedImage = incomingImage !== undefined && incomingImage === String(previousProduct.image || '').trim();
    const uploadedNewImage = Boolean(incomingImage && !isUnchangedImage && isBase64Image(incomingImage));
    const storedMedia = incomingImage !== undefined && !isUnchangedImage
      ? (incomingImage ? await persistImageWithMeta(incomingImage, name || req.params.id) : { url: '', publicId: '', storage: '' })
      : null;

    let updated;
    try {
      updated = await Product.findByIdAndUpdate(
        req.params.id,
        {
          ...(name        && { name: String(name).trim() }),
          ...(resolvedSlug !== undefined && { slug: resolvedSlug }),
          ...(seoTitle !== undefined && { seoTitle: String(seoTitle || '').trim() }),
          ...(seoDescription !== undefined && { seoDescription: String(seoDescription || '').trim() }),
          ...(imageAlt !== undefined && { imageAlt: String(imageAlt || '').trim() }),
          ...(seoContent !== undefined && { seoContent: String(seoContent || '').trim() }),
          ...(catResolution.category      !== undefined && { category: catResolution.category }),
          ...(catResolution.categories    !== undefined && { categories: catResolution.categories }),
          ...(catResolution.categoryNames !== undefined && { categoryNames: catResolution.categoryNames }),
          ...(parsedPrice !== undefined && { price: parsedPrice, pricePerKg: parsedPrice }),
          ...(oldPrice !== undefined && { oldPrice: parseFloat(oldPrice) || 0 }),
          ...(weight      !== undefined && { weight }),
          ...(badge       !== undefined && { badge }),
          ...(rating      !== undefined && { rating: parseFloat(rating) }),
          ...(emoji       && { emoji }),
          ...(storedMedia !== null && { image: storedMedia.url, imagePublicId: storedMedia.publicId, imageStorage: storedMedia.storage }),
          ...((desc !== undefined || description !== undefined) && { description: desc ?? description }),
          ...(ingredients !== undefined && { ingredients }),
          ...(tags        !== undefined && { tags }),
          ...(parsedStock !== undefined && { stock: parsedStock }),
          ...(active      !== undefined && { active: Boolean(active) }),
        },
        { returnDocument: 'after' }
      );
    } catch (updateErr) {
      if (uploadedNewImage && storedMedia?.url) {
        try { await deleteStoredImageIfUnreferenced(storedMedia); } catch {}
      }
      throw updateErr;
    }
    if (!updated) {
      if (uploadedNewImage && storedMedia?.url) {
        try { await deleteStoredImageIfUnreferenced(storedMedia); } catch {}
      }
      return res.status(404).json({ success: false, message: 'Product not found' });
    }

    // Only delete the old managed image AFTER replacement has been persisted & verified
    if (storedMedia !== null && previousProduct.image && previousProduct.image !== storedMedia.url) {
      try {
        await deleteStoredImageIfUnreferenced({
          url: previousProduct.image,
          publicId: previousProduct.imagePublicId,
          storage: previousProduct.imageStorage,
        });
      } catch (cleanupErr) {
        console.error('Old product image cleanup error:', cleanupErr.message);
      }
    }

    invalidateCache('products');
    invalidateCache('categories');
    invalidateCache('seo');
    res.json({
      success: true,
      product: updated,
      ...(storedMedia?.warning ? { imageStorageWarning: storedMedia.warning } : {}),
    });
  } catch (err) {
    res.status(err.statusCode || 500).json({ success: false, message: err.message });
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
    if (deleted.image) {
      try {
        await deleteStoredImageIfUnreferenced({
          url: deleted.image,
          publicId: deleted.imagePublicId,
          storage: deleted.imageStorage,
        });
      } catch (cleanupErr) {
        console.error('Deleted product image cleanup error:', cleanupErr.message);
      }
    }
    invalidateCache('products');
    invalidateCache('categories');
    invalidateCache('seo');
    res.json({ success: true, message: 'Product deleted' });
  } catch (err) {
    res.status(err.statusCode || 500).json({ success: false, message: err.message });
  }
});

module.exports = router;
