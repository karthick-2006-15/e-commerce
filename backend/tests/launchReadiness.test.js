const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

process.env.NODE_ENV = 'test';
if (process.env.TEST_MONGO_URI) {
  process.env.MONGO_URI = process.env.TEST_MONGO_URI;
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
process.env.RAZORPAY_MODE = 'test';

const app = require('../server');
const Product = require('../models/Product');
const Order = require('../models/Order');
const { getPriceByWeight } = require('../utils/pricing');
const { setRazorpayClientForTest } = require('../services/razorpay');

function httpRequest(server, method, reqPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const payload = body !== null ? JSON.stringify(body) : null;
    const reqHeaders = { ...headers };
    if (payload !== null) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request(
      { hostname: '127.0.0.1', port: addr.port, path: reqPath, method, headers: reqHeaders },
      (res) => {
        let raw = '';
        res.on('data', d => raw += d);
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(raw); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, json, text: raw });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function extractH1s(html) {
  return [...html.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)].map(m => m[1].replace(/<[^>]+>/g, '').trim());
}

describe('Launch Readiness Fixes (SEO, GMC, FSSAI Legal, Brand, Security & Atomic Cancellation)', () => {
  let server;
  let adminToken;

  before(async () => {
    if (mongoose.connection.readyState === 0) {
      const dns = require('dns');
      if (dns.getServers().every(s => s === '127.0.0.1' || s === '::1')) {
        dns.setServers(['8.8.8.8', '1.1.1.1']);
      }
      await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 10000 });
    } else {
      await mongoose.connection.asPromise();
    }
    server = http.createServer(app);
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    adminToken = jwt.sign(
      { id: new mongoose.Types.ObjectId().toString(), role: 'admin', email: 'test-launch@swamybakery.in' },
      process.env.JWT_SECRET,
      { expiresIn: '1h' }
    );
  });

  after(async () => {
    setRazorpayClientForTest(null);
    if (server) await new Promise(r => server.close(r));
    if (mongoose.connection.readyState !== 0) {
      await mongoose.connection.close().catch(() => {});
    }
  });

  it('enforces single H1 hierarchy across /, product, category, and policy SSR routes', async () => {
    const routes = [
      { path: '/', expectedH1: /Fresh Homemade Snacks Delivered Across India/i },
      { path: '/product/banana-chips', expectedH1: /Banana chips/i },
      { path: '/product/spicy-mixture', expectedH1: /Spicy Mixture/i },
      { path: '/category/kumari-special', expectedH1: /Kanyakumari Special/i },
      { path: '/shop', expectedH1: /Our Snack Shop/i },
      { path: '/about', expectedH1: /Our Story/i },
      { path: '/contact', expectedH1: /Get In Touch/i },
      { path: '/shipping-policy', expectedH1: /Shipping Policy/i },
      { path: '/privacy-policy', expectedH1: /Privacy Policy/i },
      { path: '/terms', expectedH1: /Terms & Conditions/i },
      { path: '/return-policy', expectedH1: /Return & Refund Policy/i },
    ];

    for (const r of routes) {
      const res = await httpRequest(server, 'GET', r.path);
      assert.equal(res.status, 200, `${r.path} must return 200`);
      const h1s = extractH1s(res.text);
      assert.equal(h1s.length, 1, `${r.path} must have exactly 1 <h1>, found ${h1s.length}: ${JSON.stringify(h1s)}`);
      assert.match(h1s[0], r.expectedH1, `${r.path} <h1> mismatch`);
    }
  });

  it('emits single canonical 250g Product JSON-LD with no unverified AggregateRating on Spicy Mixture', async () => {
    const res = await httpRequest(server, 'GET', '/product/spicy-mixture');
    assert.equal(res.status, 200);
    const ldScripts = [...res.text.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)]
      .map(m => JSON.parse(m[1]));

    const flatSchemas = ldScripts.flatMap(s => Array.isArray(s) ? s : (s['@graph'] || [s]));
    const productSchemas = flatSchemas.filter(s => s['@type'] === 'Product');
    assert.equal(productSchemas.length, 1, 'PDP must emit exactly one Product JSON-LD schema');
    assert.equal(productSchemas[0].offers.price, 100, 'Spicy Mixture 250g offer price must be ₹100');
    assert.equal(productSchemas[0].aggregateRating, undefined, 'Must not emit unverified AggregateRating without genuine verified reviews');
  });

  it('serves valid Google Merchant Center XML with <g:price>79.00 INR</g:price> in <g:shipping> matching 250g variant prices', async () => {
    const [feedRes, dbProducts] = await Promise.all([
      httpRequest(server, 'GET', '/feeds/google-merchant.xml'),
      Product.find({ active: { $ne: false } }).lean(),
    ]);
    assert.equal(feedRes.status, 200);
    assert.match(String(feedRes.headers['content-type'] || ''), /application\/xml/i);

    const items = [...feedRes.text.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(m => m[1]);
    assert.equal(items.length, dbProducts.length, 'Merchant feed must include every active product');

    for (const p of dbProducts) {
      const expected250 = getPriceByWeight(p.pricePerKg || p.price, 250);
      const itemBlock = items.find(xml => xml.includes(`<g:id>SWM-${String(p._id)}</g:id>`));
      assert.ok(itemBlock, `Feed must include product ${p.name}`);
      assert.ok(itemBlock.includes(`<g:price>${expected250}.00 INR</g:price>`), `Feed price for ${p.name} must match 250g price ₹${expected250}`);
      assert.match(itemBlock, /<g:shipping>[\s\S]*<g:price>79\.00 INR<\/g:price>[\s\S]*<\/g:shipping>/, `Feed shipping block for ${p.name} must include 79.00 INR`);
    }
  });

  it('validates Shiprocket AWB format strictly on public GET /api/shiprocket/track/:awb', async () => {
    for (const badAwb of ['ab', 'bad$awb!', 'awb%20with%20spaces', '..%2Fadmin', 'a'.repeat(45)]) {
      const res = await httpRequest(server, 'GET', `/api/shiprocket/track/${badAwb}`);
      assert.equal(res.status, 400, `Invalid AWB "${badAwb}" must be rejected with 400`);
      assert.match(String(res.json?.message || ''), /Invalid AWB/i);
    }
  });

  it('atomically restores stock EXACTLY ONCE on concurrent duplicate order cancellations', async () => {
    const ts = Date.now();
    const tempProd = await Product.create({
      name: `Atomic Cancel Snack ${ts}`,
      slug: `atomic-cancel-snack-${ts}`,
      category: 'Chips',
      categoryNames: ['Chips'],
      price: 400,
      pricePerKg: 400,
      stock: 10,
      active: true,
    });
    const orderId = `SWM-CANCEL-${ts}`;
    let refundCalls = 0;
    setRazorpayClientForTest({
      payments: {
        refund: async () => {
          refundCalls++;
          await new Promise(r => setTimeout(r, 40));
          return { id: `rfnd_${ts}` };
        },
      },
    });

    await Order.create({
      orderId,
      stockDeducted: true,
      stockRestored: false,
      items: [{ id: String(tempProd._id), name: tempProd.name, price: 200, qty: 2, weight: '500g' }],
      address: { firstName: 'Test', phone: '9876543210', email: 'test@example.com', line1: 'Road', city: 'Neyyoor', pincode: '629802' },
      payment: { method: 'online', status: 'paid', mode: 'test', razorpay_order_id: `order_c_${ts}`, razorpay_payment_id: `pay_c_${ts}` },
      subtotal: 400,
      discount: 0,
      deliveryCharge: 79,
      total: 479,
      status: 'confirmed',
    });

    try {
      // Fire 3 concurrent cancellation requests simultaneously
      const responses = await Promise.all([
        httpRequest(server, 'PUT', `/api/orders/${orderId}`, { status: 'cancelled' }, { Authorization: `Bearer ${adminToken}` }),
        httpRequest(server, 'PUT', `/api/orders/${orderId}`, { status: 'cancelled' }, { Authorization: `Bearer ${adminToken}` }),
        httpRequest(server, 'PUT', `/api/orders/${orderId}`, { status: 'cancelled' }, { Authorization: `Bearer ${adminToken}` }),
      ]);
      for (const r of responses) assert.equal(r.status, 200);

      const updatedProd = await Product.findById(tempProd._id).lean();
      assert.equal(updatedProd.stock, 12, 'Stock must be restored ONCE (10 + 2 = 12), never 14 or 16');
      assert.equal(refundCalls, 1, 'Razorpay refund must be triggered ONCE on concurrent cancellation');

      const updatedOrd = await Order.findOne({ orderId }).lean();
      assert.equal(updatedOrd.status, 'cancelled');
      assert.equal(updatedOrd.stockRestored, true);
    } finally {
      setRazorpayClientForTest(null);
      await Order.deleteOne({ orderId }).catch(() => {});
      await Product.deleteOne({ _id: tempProd._id }).catch(() => {});
    }
  });

  it('verifies brand cleanup, crawlable product links, FSSAI PDP legal copy, and Admin SW v2 versioning', async () => {
    const indexHtml = fs.readFileSync(path.join(__dirname, '../../frontend/index.html'), 'utf8');
    const appJs = fs.readFileSync(path.join(__dirname, '../../frontend/app.js'), 'utf8');
    const adminHtml = fs.readFileSync(path.join(__dirname, '../../frontend/admin.html'), 'utf8');
    const adminSw = fs.readFileSync(path.join(__dirname, '../../frontend/admin-sw.js'), 'utf8');

    assert.equal(fs.existsSync(path.join(__dirname, '../../frontend/assets/hero-sweets.webp')), false, 'AMARA SWEETS banner image must be removed');
    assert.ok(!indexHtml.includes('hero-sweets.webp'), 'index.html must not reference hero-sweets.webp');
    assert.ok(indexHtml.includes('/assets/hero-brand.webp'), 'Slide 2 must use genuine Swamy Bakery branded banner');
    assert.ok(!indexHtml.includes('50,000+'), 'Unverified 50,000+ claim must be removed');
    assert.ok(indexHtml.includes('id="homeTestimonialsSection" style="display:none"'), 'Empty Testimonials section must be hidden');
    assert.ok(!appJs.includes('function injectProductSchema'), 'Duplicate legacy injectProductSchema must be removed');
    assert.ok(appJs.includes('class="product-card-link"'), 'Product cards must render crawlable anchor links');
    assert.ok(appJs.includes('FSSAI Registration No.:</strong> 22418083000777'), 'PDP must display FSSAI registration number');
    assert.ok(appJs.includes('MRP (Inclusive of all taxes)'), 'PDP must display MRP inclusive of all taxes');
    assert.ok(appJs.includes('exact date of manufacture and batch number are printed on the package'), 'PDP must state manufacturing date practice without inventing dates');

    assert.ok(adminHtml.includes('class="admin-logged-out"'), 'Admin HTML must start logged-out hiding topbar/sidebar');
    const cssVer = adminHtml.match(/\/admin\.css\?v=(\d+)/);
    const jsVer = adminHtml.match(/\/admin\.js\?v=(\d+)/);
    const swVer = adminSw.match(/const ADMIN_CACHE = 'swamy-admin-shell-v(\d+)'/);
    assert.ok(cssVer && Number(cssVer[1]) >= 2 && jsVer && Number(jsVer[1]) >= 2, 'Admin assets must be versioned (>= v2)');
    assert.ok(swVer && Number(swVer[1]) >= 2, 'Admin SW cache version must be bumped (>= v2)');
  });
});
