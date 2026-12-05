const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const dns = require('dns');
if (dns.getServers().every(s => s === '127.0.0.1' || s === '::1')) {
  dns.setServers(['8.8.8.8', '1.1.1.1']);
}
const mongoose = require('mongoose');
const Product = require('../models/Product');
const { isBase64Image, persistImageIfBase64 } = require('../utils/imageStorage');

async function migrateProductImages() {
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 5000 });
  const products = await Product.find({});
  let migrated = 0;
  let skipped = 0;

  for (const p of products) {
    if (!isBase64Image(p.image)) {
      skipped++;
      continue;
    }
    const urlPath = persistImageIfBase64(p.image, p.name || p._id.toString());
    const diskPath = path.join(__dirname, '../../frontend', urlPath.replace(/^\//, ''));
    if (!fs.existsSync(diskPath) || fs.statSync(diskPath).size === 0) {
      throw new Error(`Verification failed for migrated image: ${diskPath}`);
    }
    await Product.updateOne({ _id: p._id }, { $set: { image: urlPath } });
    migrated++;
    console.log(`Migrated "${p.name}" -> ${urlPath} (${Math.round(fs.statSync(diskPath).size / 1024)} KB)`);
  }

  console.log(`Image migration complete: migrated=${migrated}, skipped=${skipped}`);
  await mongoose.connection.close();
}

if (require.main === module) {
  migrateProductImages().catch((err) => {
    console.error('Image migration failed:', err.message);
    process.exit(1);
  });
}

module.exports = { migrateProductImages };
