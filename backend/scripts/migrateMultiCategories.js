/**
 * Idempotent, non-destructive migration script for Swamy Bakery:
 * 1. Backfills SEO slugs on all existing Category documents.
 * 2. Ensures the single "Kumari Special" category exists (no duplicates).
 * 3. Migrates all legacy single-category Product documents to multi-category
 *    `categories: [ObjectId]` + `categoryNames: [String]` while preserving
 *    primary `category`, `_id`, prices, stock, variants, reviews, and orders.
 * 4. Associates existing Kanyakumari banana/nendran/jackfruit chips products
 *    with "Kumari Special" in addition to their existing category (no duplicates).
 *
 * Safe to run multiple times (idempotent).
 */
const dns = require('dns');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

const currentDns = dns.getServers();
if (currentDns.length === 0 || currentDns.every(s => s === '127.0.0.1' || s === '::1')) {
  dns.setServers(['8.8.8.8', '1.1.1.1']);
}

const mongoose = require('mongoose');
const Category = require('../models/Category');
const Product = require('../models/Product');

const KUMARI_SPECIAL_CONFIG = {
  name: 'Kumari Special',
  slug: 'kumari-special',
  displayHeading: 'Kanyakumari Special',
  seoTitle: 'Kumari Special Snacks | Swamy Bakery',
  seoDescription: 'Discover authentic Kanyakumari special snacks, banana chips and traditional favourites from Swamy Bakery.',
  emoji: '🌴',
  image: '/assets/hero-kanyakumari.webp',
};

const KUMARI_FEATURED_PRODUCT_PATTERN = /(banana\s*chips|nendran\s*chips|jackfruit\s*chips)/i;

function getSanitizedMongoUri() {
  let uri = (process.env.MONGO_URI || process.env.MONGODB_URI || '').trim();
  if ((uri.startsWith('"') && uri.endsWith('"')) || (uri.startsWith("'") && uri.endsWith("'"))) {
    uri = uri.slice(1, -1).trim();
  }
  return uri;
}

async function runMigration() {
  const uri = getSanitizedMongoUri();
  if (!uri) throw new Error('MONGO_URI / MONGODB_URI is not configured');

  await mongoose.connect(uri, { serverSelectionTimeoutMS: 8000 });
  console.log('✅ Connected to MongoDB for multi-category migration');

  // 1. Backfill slugs on existing categories
  const existingCategories = await Category.find({});
  let slugsUpdated = 0;
  for (const cat of existingCategories) {
    const expectedSlug = Category.slugify(cat.slug || cat.name);
    if (cat.slug !== expectedSlug) {
      cat.slug = expectedSlug;
      await cat.save();
      slugsUpdated++;
    }
  }

  // 2. Ensure single "Kumari Special" category exists (idempotent)
  let kumariCat = await Category.findOne({
    $or: [
      { slug: 'kumari-special' },
      { name: /^kumari\s+special$/i },
    ],
  });

  let kumariCreated = false;
  let kumariUpdated = false;
  if (!kumariCat) {
    kumariCat = await Category.create(KUMARI_SPECIAL_CONFIG);
    kumariCreated = true;
    console.log(`✅ Created category "${kumariCat.name}" (${kumariCat._id}, slug: ${kumariCat.slug})`);
  } else {
    let changed = false;
    for (const field of ['slug', 'displayHeading', 'seoTitle', 'seoDescription', 'image']) {
      if (!kumariCat[field] && KUMARI_SPECIAL_CONFIG[field]) {
        kumariCat[field] = KUMARI_SPECIAL_CONFIG[field];
        changed = true;
      }
    }
    if (changed) {
      await kumariCat.save();
      kumariUpdated = true;
    }
    console.log(`ℹ️  Category "${kumariCat.name}" already exists (${kumariCat._id}, slug: ${kumariCat.slug})`);
  }

  // Reload full category map
  const allCategories = await Category.find({}).lean();
  const catById = new Map(allCategories.map(c => [String(c._id), c]));
  const catByLowerName = new Map(allCategories.map(c => [String(c.name).toLowerCase(), c]));
  const catBySlug = new Map(allCategories.map(c => [String(c.slug || Category.slugify(c.name)).toLowerCase(), c]));

  // 3. Migrate all products non-destructively
  const products = await Product.find({});
  let migratedCount = 0;
  let unchangedCount = 0;
  const kumariAssignedNames = [];

  for (const prod of products) {
    const currentIdStrings = (Array.isArray(prod.categories) ? prod.categories : []).map(id => String(id));
    const nextIdSet = new Set(currentIdStrings.filter(id => catById.has(id)));

    // Preserve legacy single category assignment
    if (prod.category) {
      const legacyKey = String(prod.category).trim().toLowerCase();
      const matchedCat = catByLowerName.get(legacyKey) || catBySlug.get(Category.slugify(prod.category));
      if (matchedCat) {
        nextIdSet.add(String(matchedCat._id));
      }
    }

    // Assign authentic Kanyakumari chips products to Kumari Special in addition to their primary category
    if (KUMARI_FEATURED_PRODUCT_PATTERN.test(prod.name || '')) {
      nextIdSet.add(String(kumariCat._id));
    }

    const nextIds = [...nextIdSet];
    const nextNames = nextIds.map(id => catById.get(id)?.name).filter(Boolean);
    if (nextNames.length === 0 && prod.category) {
      nextNames.push(prod.category);
    }

    const prevIds = (Array.isArray(prod.categories) ? prod.categories : []).map(id => String(id));
    const prevNames = Array.isArray(prod.categoryNames) ? prod.categoryNames : [];

    const idsEqual = prevIds.length === nextIds.length && prevIds.every((v, i) => v === nextIds[i]);
    const namesEqual = prevNames.length === nextNames.length && prevNames.every((v, i) => v === nextNames[i]);

    if (nextIds.includes(String(kumariCat._id))) {
      kumariAssignedNames.push(prod.name);
    }

    if (!idsEqual || !namesEqual) {
      await Product.updateOne(
        { _id: prod._id },
        {
          $set: {
            categories: nextIds.map(id => new mongoose.Types.ObjectId(id)),
            categoryNames: nextNames,
            category: prod.category || nextNames[0] || 'General',
          },
        }
      );
      migratedCount++;
    } else {
      unchangedCount++;
    }
  }

  // Ensure indexes are built
  await Promise.all([Category.syncIndexes(), Product.syncIndexes()]);

  const summary = {
    totalCategories: allCategories.length,
    slugsUpdated,
    kumariCategoryId: String(kumariCat._id),
    kumariCreated,
    kumariUpdated,
    totalProducts: products.length,
    productsMigrated: migratedCount,
    productsUnchanged: unchangedCount,
    kumariSpecialProducts: kumariAssignedNames,
  };

  console.log('📊 Migration Summary:', JSON.stringify(summary, null, 2));
  await mongoose.disconnect();
  return summary;
}

if (require.main === module) {
  runMigration()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('❌ Migration failed:', err.message);
      process.exit(1);
    });
}

module.exports = { runMigration, KUMARI_SPECIAL_CONFIG };
