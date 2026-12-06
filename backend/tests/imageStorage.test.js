const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

process.env.NODE_ENV = 'test';
if (process.env.TEST_MONGO_URI) {
  process.env.MONGO_URI = process.env.TEST_MONGO_URI;
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
process.env.RAZORPAY_MODE = 'test';

const fs = require('node:fs');
const path = require('node:path');
const bcrypt = require('bcryptjs');
const app = require('../server');
const User = require('../models/User');
const Product = require('../models/Product');
const MediaAsset = require('../models/MediaAsset');
const SecurityEvent = require('../models/SecurityEvent');
const { setCloudinaryHandlersForTest, getCloudinaryConfig, cleanEnvValue } = require('../utils/imageStorage');
const { evictMediaCache } = require('../routes/media');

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
        const chunks = [];
        res.on('data', d => chunks.push(d));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const text = buf.toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, json, text, buffer: buf });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function makePngDataUri(tag) {
  const buf = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from(`swamy-test-png-${tag}`, 'utf8'),
  ]);
  return `data:image/png;base64,${buf.toString('base64')}`;
}

function makeJpegDataUri(tag) {
  const buf = Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]),
    Buffer.from(`swamy-test-jpg-${tag}`, 'utf8'),
  ]);
  return `data:image/jpeg;base64,${buf.toString('base64')}`;
}

describe('Permanent Image Storage Architecture (Cloudinary + MongoDB Atlas Fallback)', () => {
  let server;
  let adminToken;
  let customerToken;
  const createdProductIds = [];
  const createdMediaFilenames = [];
  const startedAt = new Date();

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
      { id: new mongoose.Types.ObjectId().toString(), role: 'admin', email: 'test-admin@swamybakery.in' },
      process.env.JWT_SECRET,
      { expiresIn: '1h' }
    );
    customerToken = jwt.sign(
      { id: new mongoose.Types.ObjectId().toString(), role: 'customer', email: 'test-user@swamybakery.in' },
      process.env.JWT_SECRET,
      { expiresIn: '1h' }
    );
  });

  after(async () => {
    setCloudinaryHandlersForTest(null);
    if (createdProductIds.length) {
      await Product.deleteMany({ _id: { $in: createdProductIds } });
    }
    if (createdMediaFilenames.length) {
      await MediaAsset.deleteMany({ filename: { $in: createdMediaFilenames } });
      for (const f of createdMediaFilenames) evictMediaCache(f);
    }
    await SecurityEvent.deleteMany({ createdAt: { $gte: startedAt } });
    if (server) await new Promise(r => server.close(r));
    if (mongoose.connection.readyState !== 0) {
      await mongoose.connection.close().catch(() => {});
    }
  });

  it('enforces admin RBAC on POST /api/media/upload and DELETE /api/media/:filename', async () => {
    const sampleImg = makePngDataUri(`rbac-${Date.now()}`);

    const noAuthUpload = await httpRequest(server, 'POST', '/api/media/upload', { image: sampleImg, nameHint: 'rbac' });
    assert.equal(noAuthUpload.status, 401);

    const custUpload = await httpRequest(
      server, 'POST', '/api/media/upload',
      { image: sampleImg, nameHint: 'rbac' },
      { Authorization: `Bearer ${customerToken}` }
    );
    assert.equal(custUpload.status, 403);

    const noAuthDel = await httpRequest(server, 'DELETE', '/api/media/nonexistent-test.png');
    assert.equal(noAuthDel.status, 401);

    const custDel = await httpRequest(
      server, 'DELETE', '/api/media/nonexistent-test.png',
      null,
      { Authorization: `Bearer ${customerToken}` }
    );
    assert.equal(custDel.status, 403);
  });

  it('validates file type, magic bytes, and 2MB size limit on admin uploads and product creation', async () => {
    // 1. Disallowed SVG / script data URI
    const svgRes = await httpRequest(
      server, 'POST', '/api/media/upload',
      { image: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=', nameHint: 'svg-test' },
      { Authorization: `Bearer ${adminToken}` }
    );
    assert.equal(svgRes.status, 400);

    // 2. Spoofed magic bytes (claims image/png, actually plain text)
    const spoofed = `data:image/png;base64,${Buffer.from('not-a-real-png-file').toString('base64')}`;
    const spoofUpload = await httpRequest(
      server, 'POST', '/api/media/upload',
      { image: spoofed, nameHint: 'spoof-test' },
      { Authorization: `Bearer ${adminToken}` }
    );
    assert.equal(spoofUpload.status, 400);
    assert.match(spoofUpload.json.message, /Invalid or corrupted PNG/i);

    const spoofProd = await httpRequest(
      server, 'POST', '/api/products',
      { name: `Spoof Product ${Date.now()}`, category: 'Chips', pricePerKg: 400, image: spoofed },
      { Authorization: `Bearer ${adminToken}` }
    );
    assert.equal(spoofProd.status, 400);

    // 3. Oversized image (> 2MB decoded)
    const oversizedBuf = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(2 * 1024 * 1024 + 64, 0x41),
    ]);
    const bigUri = `data:image/png;base64,${oversizedBuf.toString('base64')}`;
    const bigRes = await httpRequest(
      server, 'POST', '/api/media/upload',
      { image: bigUri, nameHint: 'too-large' },
      { Authorization: `Bearer ${adminToken}` }
    );
    assert.equal(bigRes.status, 400);
    assert.match(bigRes.json.message, /2MB/i);
  });

  it('persists uploads to MongoDB Atlas, deduplicates identical bytes, and survives Render restart (cache eviction)', async () => {
    setCloudinaryHandlersForTest(null);
    const uniqueImg = makePngDataUri(`dedup-${Date.now()}`);

    const first = await httpRequest(
      server, 'POST', '/api/media/upload',
      { image: uniqueImg, nameHint: 'First Snack Name' },
      { Authorization: `Bearer ${adminToken}` }
    );
    assert.equal(first.status, 201);
    assert.equal(first.json.success, true);
    assert.equal(first.json.storage, 'mongodb');
    assert.ok(first.json.url.startsWith('/api/media/'));
    const filename = first.json.publicId;
    createdMediaFilenames.push(filename);

    // Uploading identical bytes under a DIFFERENT nameHint must deduplicate to the same stored asset
    const second = await httpRequest(
      server, 'POST', '/api/media/upload',
      { image: uniqueImg, nameHint: 'Completely Different Name' },
      { Authorization: `Bearer ${adminToken}` }
    );
    assert.equal(second.status, 201);
    assert.equal(second.json.url, first.json.url, 'Identical image bytes must deduplicate to a single MediaAsset');

    // Simulate Render restart / cold container by evicting in-memory LRU cache
    evictMediaCache(filename);

    const fetched = await httpRequest(server, 'GET', first.json.url);
    assert.equal(fetched.status, 200);
    assert.equal(fetched.headers['content-type'], 'image/png');
    assert.ok(String(fetched.headers['cache-control'] || '').includes('immutable'));
    assert.ok(fetched.headers['etag']);

    const cached304 = await httpRequest(server, 'GET', first.json.url, null, {
      'If-None-Match': fetched.headers['etag'],
    });
    assert.equal(cached304.status, 304);

    // Delete unreferenced media cleanly
    const del = await httpRequest(
      server, 'DELETE', `/api/media/${filename}`,
      null,
      { Authorization: `Bearer ${adminToken}` }
    );
    assert.equal(del.status, 200);
    assert.equal(del.json.deleted, true);

    const afterDel = await httpRequest(server, 'GET', first.json.url);
    assert.equal(afterDel.status, 404);
  });

  it('handles product create, safe replacement (deleting old image only after update), ref-guard 409, and delete cleanup', async () => {
    setCloudinaryHandlersForTest(null);
    const ts = Date.now();
    const img1 = makePngDataUri(`lifecycle-1-${ts}`);
    const img2 = makeJpegDataUri(`lifecycle-2-${ts}`);

    // 1. Create product with image #1
    const createdRes = await httpRequest(
      server, 'POST', '/api/products',
      { name: `Temp Media Snack ${ts}`, category: 'Chips', pricePerKg: 500, image: img1, imageAlt: 'Fresh Kanyakumari Test Snack' },
      { Authorization: `Bearer ${adminToken}` }
    );
    assert.equal(createdRes.status, 201);
    const prod = createdRes.json.product;
    createdProductIds.push(prod._id);
    assert.equal(prod.imageStorage, 'mongodb');
    assert.ok(prod.image.startsWith('/api/media/'));
    const img1File = prod.imagePublicId;
    createdMediaFilenames.push(img1File);

    // Verify image #1 is live
    const get1 = await httpRequest(server, 'GET', prod.image);
    assert.equal(get1.status, 200);
    assert.equal(get1.headers['content-type'], 'image/png');

    // 2. Attempting to delete image #1 while referenced by product must fail with 409
    const blockedDel = await httpRequest(
      server, 'DELETE', `/api/media/${img1File}`,
      null,
      { Authorization: `Bearer ${adminToken}` }
    );
    assert.equal(blockedDel.status, 409);

    // 3. Updating non-image fields while sending back the same image URL must preserve image & metadata
    const editPriceRes = await httpRequest(
      server, 'PUT', `/api/products/${prod._id}`,
      { pricePerKg: 550, image: prod.image },
      { Authorization: `Bearer ${adminToken}` }
    );
    assert.equal(editPriceRes.status, 200);
    assert.equal(editPriceRes.json.product.image, prod.image);
    assert.equal(editPriceRes.json.product.imagePublicId, img1File);
    assert.equal(editPriceRes.json.product.imageStorage, 'mongodb');
    assert.equal((await httpRequest(server, 'GET', prod.image)).status, 200);

    // 4. Replace image with image #2 -> image #2 returns 200, old image #1 is automatically removed (404)
    const replaceRes = await httpRequest(
      server, 'PUT', `/api/products/${prod._id}`,
      { image: img2 },
      { Authorization: `Bearer ${adminToken}` }
    );
    assert.equal(replaceRes.status, 200);
    const updated = replaceRes.json.product;
    assert.notEqual(updated.image, prod.image);
    assert.equal(updated.imageStorage, 'mongodb');
    const img2File = updated.imagePublicId;
    createdMediaFilenames.push(img2File);

    const get2 = await httpRequest(server, 'GET', updated.image);
    assert.equal(get2.status, 200);
    assert.equal(get2.headers['content-type'], 'image/jpeg');

    const oldGone = await httpRequest(server, 'GET', prod.image);
    assert.equal(oldGone.status, 404, 'Replaced unreferenced old image must be cleaned up');

    // 5. Delete product -> image #2 is cleaned up automatically (404)
    const delProdRes = await httpRequest(
      server, 'DELETE', `/api/products/${prod._id}`,
      null,
      { Authorization: `Bearer ${adminToken}` }
    );
    assert.equal(delProdRes.status, 200);

    const img2Gone = await httpRequest(server, 'GET', updated.image);
    assert.equal(img2Gone.status, 404, 'Deleted product image must be cleaned up');
  });

  it('uses Cloudinary primary storage with f_auto,q_auto optimization and destroys old assets on replace/delete', async () => {
    const uploadedPublicIds = [];
    const destroyedPublicIds = [];

    setCloudinaryHandlersForTest({
      upload: async ({ publicId }) => {
        uploadedPublicIds.push(publicId);
        return {
          secure_url: `https://res.cloudinary.com/demo-swamy/image/upload/v1700000000/${publicId}.jpg`,
          public_id: publicId,
        };
      },
      destroy: async (publicId) => {
        destroyedPublicIds.push(publicId);
        return { result: 'ok' };
      },
    });

    try {
      const ts = Date.now();
      const img1 = makePngDataUri(`cloud-1-${ts}`);
      const img2 = makeJpegDataUri(`cloud-2-${ts}`);

      const createRes = await httpRequest(
        server, 'POST', '/api/products',
        { name: `Cloud Snack ${ts}`, category: 'Chips', pricePerKg: 480, image: img1 },
        { Authorization: `Bearer ${adminToken}` }
      );
      assert.equal(createRes.status, 201);
      const prod = createRes.json.product;
      createdProductIds.push(prod._id);

      assert.equal(prod.imageStorage, 'cloudinary');
      assert.ok(prod.image.includes('res.cloudinary.com/demo-swamy/image/upload/f_auto,q_auto,w_900,c_limit/'));
      assert.equal(uploadedPublicIds.length, 1);
      assert.equal(destroyedPublicIds.length, 0);
      const firstPublicId = prod.imagePublicId;

      // Non-image edit passes back the same Cloudinary URL -> must NOT destroy or clobber publicId
      const editRes = await httpRequest(
        server, 'PUT', `/api/products/${prod._id}`,
        { pricePerKg: 520, image: prod.image },
        { Authorization: `Bearer ${adminToken}` }
      );
      assert.equal(editRes.status, 200);
      assert.equal(editRes.json.product.imagePublicId, firstPublicId);
      assert.equal(destroyedPublicIds.length, 0);

      // Replace image -> uploads #2 and destroys #1
      const repRes = await httpRequest(
        server, 'PUT', `/api/products/${prod._id}`,
        { image: img2 },
        { Authorization: `Bearer ${adminToken}` }
      );
      assert.equal(repRes.status, 200);
      assert.equal(uploadedPublicIds.length, 2);
      assert.deepEqual(destroyedPublicIds, [firstPublicId]);
      const secondPublicId = repRes.json.product.imagePublicId;

      // Delete product -> destroys #2
      const delRes = await httpRequest(
        server, 'DELETE', `/api/products/${prod._id}`,
        null,
        { Authorization: `Bearer ${adminToken}` }
      );
      assert.equal(delRes.status, 200);
      assert.deepEqual(destroyedPublicIds, [firstPublicId, secondPublicId]);
    } finally {
      setCloudinaryHandlersForTest(null);
    }
  });

  it('serves source-map-free vendored Leaflet & DOMPurify with strict CSP allowing Cloudinary & Razorpay without weakening connect-src', async () => {
    const homeRes = await httpRequest(server, 'GET', '/');
    assert.equal(homeRes.status, 200);
    const csp = String(homeRes.headers['content-security-policy'] || '');
    assert.ok(csp.includes("default-src 'self'"), 'default-src must stay locked to self');
    assert.ok(csp.includes("object-src 'none'"), 'object-src must stay none');
    assert.ok(csp.includes('https://res.cloudinary.com'), 'img-src must allow Cloudinary CDN');
    assert.ok(/script-src[^;]*https:\/\/cdn\.razorpay\.com/.test(csp), 'script-src must allow cdn.razorpay.com');
    assert.ok(!/script-src[^;]*https:\/\/cdnjs\.cloudflare\.com/.test(csp), 'unused cdnjs.cloudflare.com should not remain in script-src');
    assert.ok(!/connect-src[^;]*https:\/\/unpkg\.com/.test(csp), 'connect-src must NOT be weakened to allow unpkg.com');
    assert.ok(!/connect-src[^;]*https:\/\/cdnjs\.cloudflare\.com/.test(csp), 'connect-src must NOT be weakened to allow cdnjs.cloudflare.com');
    assert.ok(homeRes.text.includes('/vendor/leaflet/leaflet.js'));
    assert.ok(homeRes.text.includes('/vendor/dompurify/purify.min.js'));
    assert.ok(!homeRes.text.includes('cdnjs.cloudflare.com'));

    for (const vendorPath of [
      '/vendor/leaflet/leaflet.js',
      '/vendor/leaflet/leaflet.css',
      '/vendor/dompurify/purify.min.js',
    ]) {
      const res = await httpRequest(server, 'GET', vendorPath);
      assert.equal(res.status, 200, `${vendorPath} must return 200`);
      assert.ok(String(res.headers['cache-control'] || '').includes('immutable'));
      assert.ok(!/sourceMappingURL/i.test(res.text), `${vendorPath} must have sourceMappingURL stripped for zero console warnings`);
    }

    const markerRes = await httpRequest(server, 'GET', '/vendor/leaflet/images/marker-icon.png');
    assert.equal(markerRes.status, 200);
    assert.equal(markerRes.headers['content-type'], 'image/png');
  });

  it('completes all 10 admin auth, product creation, expired/missing/invalid JWT, non-admin, and Cloudinary 401 resilience checks', async () => {
    const ts = Date.now();
    const tempEmail = `temp-admin-auth-${ts}@swamybakery.test`;
    const tempPass = 'AdminTest#2026!';
    const hashedPassword = await bcrypt.hash(tempPass, 10);
    const tempAdmin = await User.create({
      name: 'Temp Auth Admin',
      email: tempEmail,
      phone: '9000000099',
      password: hashedPassword,
      role: 'admin',
      tokenVersion: 0,
    });

    const localCreatedProducts = [];
    const localCreatedMedia = [];

    try {
      // 1. Real Admin Login -> valid JWT + GET /api/admin/session succeeds
      const loginRes = await httpRequest(server, 'POST', '/api/users/login', {
        email: tempEmail,
        password: tempPass,
      });
      assert.equal(loginRes.status, 200);
      assert.equal(loginRes.json.success, true);
      assert.ok(loginRes.json.token, 'Admin login must return JWT token');
      assert.equal(loginRes.json.user.role, 'admin');
      const liveAdminJwt = loginRes.json.token;

      const sessRes = await httpRequest(server, 'GET', '/api/admin/session', null, {
        Authorization: `Bearer ${liveAdminJwt}`,
      });
      assert.equal(sessRes.status, 200);
      assert.equal(sessRes.json.user.role, 'admin');
      assert.ok(sessRes.json.expiresAt > Date.now());

      // 2. Create a product with an image using the real logged-in admin JWT
      setCloudinaryHandlersForTest(null);
      const img1 = makePngDataUri(`auth-create-${ts}`);
      const prodWithImgRes = await httpRequest(
        server, 'POST', '/api/products',
        { name: `Auth Snack ${ts}`, category: 'Chips', pricePerKg: 420, image: img1, desc: 'Freshly fried', ingredients: 'Banana, Oil', tags: ['fresh', 'chips'] },
        { Authorization: `Bearer ${liveAdminJwt}` }
      );
      assert.equal(prodWithImgRes.status, 201);
      const p1 = prodWithImgRes.json.product;
      localCreatedProducts.push(p1._id);
      localCreatedMedia.push(p1.imagePublicId);
      assert.ok(p1.image.startsWith('/api/media/'));
      assert.equal((await httpRequest(server, 'GET', p1.image)).status, 200);

      // 3. Create a product without uploading a new image (empty image / existing URL)
      const prodNoImgRes = await httpRequest(
        server, 'POST', '/api/products',
        { name: `NoImg Snack ${ts}`, category: 'Chips', pricePerKg: 350, image: '' },
        { Authorization: `Bearer ${liveAdminJwt}` }
      );
      assert.equal(prodNoImgRes.status, 201);
      localCreatedProducts.push(prodNoImgRes.json.product._id);
      assert.equal(prodNoImgRes.json.product.image, '');

      // 4. Edit existing product without changing image (preserves image + metadata)
      const editRes = await httpRequest(
        server, 'PUT', `/api/products/${p1._id}`,
        { name: `Auth Snack Edited ${ts}`, pricePerKg: 440, image: p1.image },
        { Authorization: `Bearer ${liveAdminJwt}` }
      );
      assert.equal(editRes.status, 200);
      assert.equal(editRes.json.product.image, p1.image);
      assert.equal(editRes.json.product.pricePerKg, 440);
      assert.equal((await httpRequest(server, 'GET', p1.image)).status, 200);

      // 5. Replace existing product image -> new returns 200, old cleaned up (404)
      const img2 = makeJpegDataUri(`auth-replace-${ts}`);
      const repRes = await httpRequest(
        server, 'PUT', `/api/products/${p1._id}`,
        { image: img2 },
        { Authorization: `Bearer ${liveAdminJwt}` }
      );
      assert.equal(repRes.status, 200);
      const p1Rep = repRes.json.product;
      localCreatedMedia.push(p1Rep.imagePublicId);
      assert.equal((await httpRequest(server, 'GET', p1Rep.image)).status, 200);
      assert.equal((await httpRequest(server, 'GET', p1.image)).status, 404);

      // 6. Expired JWT handling -> 401 across products, media upload, and admin session
      const expiredJwt = jwt.sign(
        { id: String(tempAdmin._id), email: tempEmail, role: 'admin', tv: 0 },
        process.env.JWT_SECRET,
        { expiresIn: -10 }
      );
      for (const [m, ep, body] of [
        ['GET', '/api/admin/session', null],
        ['POST', '/api/products', { name: 'Expired Test', category: 'Chips', pricePerKg: 300 }],
        ['POST', '/api/media/upload', { image: img1, nameHint: 'expired' }],
      ]) {
        const r = await httpRequest(server, m, ep, body, { Authorization: `Bearer ${expiredJwt}` });
        assert.equal(r.status, 401, `Expired JWT must return 401 on ${m} ${ep}`);
        assert.match(r.json.message, /expired|invalid/i);
      }

      // 7. Missing JWT handling -> 401
      for (const [m, ep, body] of [
        ['GET', '/api/admin/session', null],
        ['POST', '/api/products', { name: 'Missing Auth', category: 'Chips', pricePerKg: 300 }],
        ['POST', '/api/media/upload', { image: img1, nameHint: 'missing' }],
      ]) {
        const r = await httpRequest(server, m, ep, body);
        assert.equal(r.status, 401, `Missing JWT must return 401 on ${m} ${ep}`);
      }

      // 8. Invalid JWT handling -> 401
      const wrongSecretJwt = jwt.sign({ id: String(tempAdmin._id), role: 'admin' }, 'wrong-secret-xyz');
      for (const badTok of ['not.a.valid.jwt', wrongSecretJwt]) {
        const r = await httpRequest(server, 'POST', '/api/products', { name: 'Bad JWT', category: 'Chips', pricePerKg: 300 }, {
          Authorization: `Bearer ${badTok}`,
        });
        assert.equal(r.status, 401);
      }

      // 9. Non-admin user attempting product creation & image upload -> 403
      const custProdRes = await httpRequest(
        server, 'POST', '/api/products',
        { name: 'Customer Hack', category: 'Chips', pricePerKg: 300, image: img1 },
        { Authorization: `Bearer ${customerToken}` }
      );
      assert.equal(custProdRes.status, 403);
      assert.equal((await httpRequest(server, 'GET', '/api/admin/session', null, { Authorization: `Bearer ${customerToken}` })).status, 403);

      // 10a. Cloudinary upstream 401 (e.g. bad Render API key) must NEVER masquerade as Admin 401
      //      and must fall back cleanly to permanent MongoDB Atlas MediaAsset + log safe health diagnostic
      let cloudUploadAttempts = 0;
      setCloudinaryHandlersForTest({
        upload: async () => {
          cloudUploadAttempts++;
          const axErr = new Error('Request failed with status code 401');
          axErr.response = { status: 401, data: { error: { message: 'Invalid api_key 123456' } } };
          throw axErr;
        },
      });
      const fallbackImg = makePngDataUri(`cloud-401-fallback-${ts}`);
      const fbRes = await httpRequest(
        server, 'POST', '/api/products',
        { name: `CloudFallback ${ts}`, category: 'Chips', pricePerKg: 500, image: fallbackImg },
        { Authorization: `Bearer ${liveAdminJwt}` }
      );
      assert.equal(fbRes.status, 201, 'Upstream Cloudinary 401 must fall back to MongoDB permanent storage instead of failing with misleading 401');
      assert.equal(fbRes.json.product.imageStorage, 'mongodb');
      assert.ok(fbRes.json.product.image.startsWith('/api/media/'));
      assert.match(String(fbRes.json.imageStorageWarning || ''), /Cloudinary authentication failed/i);
      localCreatedProducts.push(fbRes.json.product._id);
      localCreatedMedia.push(fbRes.json.product.imagePublicId);
      assert.equal((await httpRequest(server, 'GET', fbRes.json.product.image)).status, 200);

      // Config health reports Cloudinary lastError safely without exposing secrets
      const healthRes = await httpRequest(server, 'GET', '/api/admin/config-health', null, {
        Authorization: `Bearer ${liveAdminJwt}`,
      });
      assert.equal(healthRes.status, 200);
      assert.ok(healthRes.json.cloudinary);
      assert.equal(healthRes.json.cloudinary.lastError?.upstreamStatus, 401);

      // 10b. Failed product creation (e.g. duplicate slug / invalid price) must NOT invoke image upload
      cloudUploadAttempts = 0;
      const failBeforeUpload = await httpRequest(
        server, 'POST', '/api/products',
        { name: `Invalid Price ${ts}`, category: 'Chips', pricePerKg: -50, image: makePngDataUri(`never-upload-${ts}`) },
        { Authorization: `Bearer ${liveAdminJwt}` }
      );
      assert.equal(failBeforeUpload.status, 400);
      assert.equal(cloudUploadAttempts, 0, 'Validation failure must happen before any Cloudinary/media upload');

      // 10c. Env sanitizer strips wrapping quotes cleanly
      assert.equal(cleanEnvValue('"my_cloud"'), 'my_cloud');
      assert.equal(cleanEnvValue(" 'secret_123' "), 'secret_123');
      assert.equal(typeof getCloudinaryConfig().enabled, 'boolean');

      // 10d. Verify frontend admin.js preserves form data on 401 & prevents double-submit
      const adminJs = fs.readFileSync(path.join(__dirname, '../../frontend/admin.js'), 'utf8');
      assert.ok(adminJs.includes('handleAdminSessionExpired'), 'admin.js must handle expired sessions gracefully');
      assert.ok(adminJs.includes('_reauthPreservingWork'), 'admin.js must preserve unsaved product form & image across re-login');
      assert.ok(adminJs.includes('/admin/session'), 'admin.js must validate stored JWT on load');
      assert.ok(adminJs.includes('_savingProduct'), 'admin.js must prevent double-submit duplicate uploads');
    } finally {
      setCloudinaryHandlersForTest(null);
      if (localCreatedProducts.length) {
        await Product.deleteMany({ _id: { $in: localCreatedProducts } });
      }
      if (localCreatedMedia.length) {
        await MediaAsset.deleteMany({ filename: { $in: localCreatedMedia } });
        for (const f of localCreatedMedia) evictMediaCache(f);
      }
      await User.deleteOne({ _id: tempAdmin._id });
    }
  });
});
