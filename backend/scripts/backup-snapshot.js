const fs = require('fs');
const path = require('path');
const dns = require('dns');
const mongoose = require('mongoose');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

if (dns.getServers().every(s => s === '127.0.0.1' || s === '::1')) {
  dns.setServers(['8.8.8.8', '1.1.1.1']);
}

const Product = require('../models/Product');
const Order = require('../models/Order');
const User = require('../models/User');
const Category = require('../models/Category');
const Coupon = require('../models/Coupon');

async function exportSnapshot(outPath) {
  await mongoose.connect(process.env.MONGO_URI);
  try {
    const [products, orders, users, categories, coupons] = await Promise.all([
      Product.find({}).lean(),
      Order.find({}).lean(),
      User.find({}, '-password').lean(),
      Category.find({}).lean(),
      Coupon.find({}).lean(),
    ]);
    const snapshot = {
      exportedAt: new Date().toISOString(),
      counts: {
        products: products.length,
        orders: orders.length,
        users: users.length,
        categories: categories.length,
        coupons: coupons.length,
      },
      data: { products, orders, users, categories, coupons },
    };
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(snapshot, null, 2));
    return snapshot.counts;
  } finally {
    await mongoose.connection.close();
  }
}

if (require.main === module) {
  const target = process.argv[2] || path.join(__dirname, '../backups', `snapshot-${Date.now()}.json`);
  exportSnapshot(target)
    .then((counts) => {
      console.log('Backup snapshot created:', target, counts);
      process.exit(0);
    })
    .catch((err) => {
      console.error('Backup failed:', err.message);
      process.exit(1);
    });
}

module.exports = { exportSnapshot };
