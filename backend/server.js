const fs        = require('fs');
const express   = require('express');
const cors      = require('cors');
const dotenv    = require('dotenv');
const mongoose  = require('mongoose');
const morgan    = require('morgan');
const path      = require('path');
const helmet    = require('helmet');
const compression = require('compression');
const mongoSanitize = require('express-mongo-sanitize');
const { globalApiLimiter, authLimiter, checkoutLimiter, passwordResetLimiter } = require('./middleware/rateLimiters');

dotenv.config();

const app  = express();
const PORT = process.env.PORT || 5000;
app.set('trust proxy', 1);

// ─── Middleware ───────────────────────────────────────────────
app.use(compression({
  threshold: 512,
  filter: (req, res) => {
    const type = res.getHeader('Content-Type') || '';
    if (/\b(image\/|audio\/|video\/|font\/woff2)/i.test(String(type))) return false;
    return compression.filter(req, res);
  },
}));
app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: true,
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", "https://checkout.razorpay.com", "https://unpkg.com", "https://cdnjs.cloudflare.com", "https://cdn.jsdelivr.net"],
      scriptSrcAttr: ["'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com", "https://unpkg.com", "https://cdn.jsdelivr.net"],
      fontSrc: ["'self'", "https://fonts.gstatic.com", "https://unpkg.com", "https://cdn.jsdelivr.net", "data:"],
      imgSrc: [
        "'self'",
        "data:",
        "blob:",
        "https://images.pexels.com",
        "https://images.unsplash.com",
        "https://tile.openstreetmap.org",
        "https://a.tile.openstreetmap.org",
        "https://b.tile.openstreetmap.org",
        "https://c.tile.openstreetmap.org",
        "https://unpkg.com",
        "https://checkout.razorpay.com",
        "https://cdn.razorpay.com",
      ],
      connectSrc: [
        "'self'",
        "https://api.razorpay.com",
        "https://checkout.razorpay.com",
        "https://lumberjack.razorpay.com",
        "https://lumberjack-cx.razorpay.com",
        "https://nominatim.openstreetmap.org",
      ],
      frameSrc: ["'self'", "https://api.razorpay.com", "https://checkout.razorpay.com"],
      formAction: ["'self'", "https://formsubmit.co"],
      workerSrc: ["'self'"],
      manifestSrc: ["'self'"],
      objectSrc: ["'none'"],
      upgradeInsecureRequests: process.env.NODE_ENV === 'production' ? [] : null,
    },
  },
  crossOriginOpenerPolicy: false,
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
}));

const devOrigins = process.env.NODE_ENV === 'production'
  ? []
  : ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://localhost:5500', 'http://127.0.0.1:5500'];
const allowedOrigins = [
  ...(process.env.ALLOWED_ORIGINS || 'http://localhost:5000,http://127.0.0.1:5000,https://swamybakery.in,https://www.swamybakery.in')
    .split(',')
    .map(o => o.trim())
    .filter(Boolean),
  ...devOrigins,
  ...(process.env.RENDER_EXTERNAL_URL ? [process.env.RENDER_EXTERNAL_URL.trim()] : []),
];
app.use(cors({
  origin: (origin, cb) => {
    if (!origin || allowedOrigins.includes(origin)) return cb(null, true);
    return cb(new Error('Not allowed by CORS'));
  }
}));
app.use(express.json({
  limit: '5mb',
  verify: (req, res, buf) => { req.rawBody = buf; }
}));
app.use(mongoSanitize());
app.use(morgan('dev'));

// ─── Rate Limiters (before API routes) ────────────────────────
app.use('/api/', globalApiLimiter);
app.use('/api/users/login', authLimiter);
app.use('/api/users/register', authLimiter);
app.use('/api/users/forgot-password', passwordResetLimiter);
app.use('/api/users/verify-reset-otp', passwordResetLimiter);
app.use('/api/users/reset-password', passwordResetLimiter);
app.use('/api/payments/create-order', checkoutLimiter);
app.use('/api/orders', (req, res, next) => req.method === 'POST' ? checkoutLimiter(req, res, next) : next());

// ─── Routes (registered ONCE) ────────────────────────────────
const User = require('./models/User');
const bcrypt = require('bcryptjs');

// Auto-create default admin user ONLY when DEFAULT_ADMIN_PASSWORD is explicitly configured
async function setupDefaultAdmin() {
  try {
    const adminExists = await User.findOne({ role: 'admin' });
    if (!adminExists) {
      const initPass = process.env.DEFAULT_ADMIN_PASSWORD;
      if (!initPass || initPass.length < 12) {
        console.warn('⚠️ No admin user exists and DEFAULT_ADMIN_PASSWORD (>=12 chars) is not set. Create an admin via makeAdmin.js.');
        return;
      }
      const hashedPassword = await bcrypt.hash(initPass, 12);
      await User.create({
        name: 'Super Admin',
        email: (process.env.DEFAULT_ADMIN_EMAIL || 'admin@swamybakery.com').toLowerCase(),
        phone: '9999999999',
        password: hashedPassword,
        role: 'admin',
        mustChangePassword: true,
      });
      console.log('✅ Initial Admin created (password change required on first login)');
    }
  } catch (err) {
    console.error('Error creating default admin:', err.message);
  }
}
mongoose.connection.once('open', setupDefaultAdmin);

app.use('/api/coupons',    require('./routes/coupons'));
app.use('/api/categories', require('./routes/categories'));
app.use('/api/products',   require('./routes/products'));
app.use('/api/orders',     require('./routes/orders'));
app.use('/api/users',      require('./routes/users'));
app.use('/api/shiprocket', require('./routes/shiprocket'));
app.use('/api/payments',   require('./routes/payments'));
app.use('/api/push',       require('./routes/push'));
app.use('/api/security',   require('./routes/security'));
app.use('/api/location',   require('./routes/location'));
app.use('/api/settings',   require('./routes/settings'));
app.use('/api/admin',      require('./routes/adminMobile'));

// ─── DB Connection ────────────────────────────────────────────
// Workaround for Windows/local setups where Node's c-ares resolver defaults to 127.0.0.1
const dns = require('dns');
const currentDnsServers = dns.getServers();
if (currentDnsServers.length === 0 || currentDnsServers.every(s => s === '127.0.0.1' || s === '::1')) {
  dns.setServers(['8.8.8.8', '1.1.1.1']);
}

mongoose.set('bufferCommands', false);

function getSanitizedMongoUri() {
  let uri = (process.env.MONGO_URI || process.env.MONGODB_URI || '').trim();
  if ((uri.startsWith('"') && uri.endsWith('"')) || (uri.startsWith("'") && uri.endsWith("'"))) {
    uri = uri.slice(1, -1).trim();
  }
  return uri;
}

let _reconnectTimer = null;
async function connectDB() {
  const uri = getSanitizedMongoUri();
  if (!uri || (!uri.startsWith('mongodb://') && !uri.startsWith('mongodb+srv://'))) {
    console.error('❌ MONGO_URI is missing or invalid (must start with mongodb:// or mongodb+srv://)');
    return false;
  }
  try {
    await mongoose.connect(uri, {
      serverSelectionTimeoutMS: 5000,
      heartbeatFrequencyMS: 10000,
      maxPoolSize: 25,
    });
    console.log('✅ MongoDB connected');
    return true;
  } catch (err) {
    console.error(`❌ MongoDB connection failed (${err.codeName || err.code || 'ERR'}): ${err.message}`);
    return false;
  }
}

mongoose.connection.on('disconnected', () => {
  console.warn('⚠️ MongoDB disconnected');
  if (require.main === module && !_reconnectTimer) {
    _reconnectTimer = setTimeout(async () => {
      _reconnectTimer = null;
      if (mongoose.connection.readyState === 0) {
        await connectDB();
      }
    }, 10000);
  }
});

mongoose.connection.on('error', (err) => {
  console.error('MongoDB runtime error:', err.message);
});

if (require.main !== module) {
  connectDB();
}

// ─── Health & Readiness Checks ────────────────────────────────
app.get('/api/health', (req, res) => {
  const dbConnected = mongoose.connection.readyState === 1;
  res.json({
    status: 'ok',
    db: dbConnected ? 'connected' : 'disconnected',
    uptimeSeconds: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
    message: dbConnected
      ? 'Swamy Bakery API is running 🍰'
      : 'Swamy Bakery API is running (MongoDB disconnected — reconnecting)',
  });
});

app.get('/api/ready', (req, res) => {
  if (mongoose.connection.readyState !== 1) {
    return res.status(503).json({ status: 'not_ready', db: 'disconnected' });
  }
  res.json({ status: 'ready', db: 'connected' });
});

app.get('/api/config', (req, res) => {
  try {
    const { getRazorpayConfig } = require('./services/razorpay');
    const { keyId, mode } = getRazorpayConfig();
    res.set('Cache-Control', 'public, max-age=30');
    res.json({ success: true, razorpayKeyId: keyId, razorpayMode: mode });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ─── SEO Dynamic Sitemap & Category SSR Metadata ──────────────
const Category = require('./models/Category');
const Product = require('./models/Product');
const { getCache, setCache } = require('./utils/cache');

const SITE_ORIGIN = 'https://swamybakery.in';
const KUMARI_SPECIAL_DEFAULTS = {
  name: 'Kumari Special',
  slug: 'kumari-special',
  displayHeading: 'Kanyakumari Special',
  seoTitle: 'Kumari Special Snacks | Swamy Bakery',
  seoDescription: 'Discover authentic Kanyakumari special snacks, banana chips and traditional favourites from Swamy Bakery.',
  image: '/assets/hero-kanyakumari.webp',
};

function escapeHtmlAttr(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function toAbsoluteUrl(imgPath) {
  if (!imgPath) return `${SITE_ORIGIN}/logo.png`;
  if (/^https?:\/\//i.test(imgPath)) return imgPath;
  return `${SITE_ORIGIN}${imgPath.startsWith('/') ? '' : '/'}${imgPath}`;
}

app.get('/sitemap.xml', async (req, res) => {
  try {
    const cachedXml = getCache('categories:sitemap_xml');
    if (cachedXml) {
      res.set('Content-Type', 'application/xml; charset=utf-8');
      res.set('Cache-Control', 'public, max-age=300');
      return res.send(cachedXml);
    }

    const today = new Date().toISOString().slice(0, 10);
    const urls = [
      { loc: `${SITE_ORIGIN}/`,                changefreq: 'daily',   priority: '1.0' },
      { loc: `${SITE_ORIGIN}/shop`,            changefreq: 'daily',   priority: '0.9' },
      { loc: `${SITE_ORIGIN}/category/kumari-special`, changefreq: 'daily', priority: '0.9' },
      { loc: `${SITE_ORIGIN}/about`,           changefreq: 'monthly', priority: '0.6' },
      { loc: `${SITE_ORIGIN}/contact`,         changefreq: 'monthly', priority: '0.6' },
      { loc: `${SITE_ORIGIN}/shipping-policy`, changefreq: 'yearly',  priority: '0.3' },
      { loc: `${SITE_ORIGIN}/privacy-policy`,  changefreq: 'yearly',  priority: '0.3' },
      { loc: `${SITE_ORIGIN}/terms`,           changefreq: 'yearly',  priority: '0.3' },
      { loc: `${SITE_ORIGIN}/return-policy`,   changefreq: 'yearly',  priority: '0.3' },
    ];
    const seen = new Set(urls.map(u => u.loc));

    if (mongoose.connection.readyState === 1) {
      const cats = await Category.find({}).select('name slug updatedAt').lean();
      for (const c of cats) {
        const slug = c.slug || Category.slugify(c.name);
        if (!slug) continue;
        const loc = `${SITE_ORIGIN}/category/${slug}`;
        if (!seen.has(loc)) {
          seen.add(loc);
          urls.push({
            loc,
            lastmod: c.updatedAt ? new Date(c.updatedAt).toISOString().slice(0, 10) : today,
            changefreq: 'daily',
            priority: '0.8',
          });
        }
      }
    }

    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map(u =>
      `  <url>\n    <loc>${escapeXml(u.loc)}</loc>\n    <lastmod>${escapeXml(u.lastmod || today)}</lastmod>\n    <changefreq>${u.changefreq}</changefreq>\n    <priority>${u.priority}</priority>\n  </url>`
    ).join('\n')}\n</urlset>\n`;

    setCache('categories:sitemap_xml', xml, 60000);
    res.set('Content-Type', 'application/xml; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=300');
    res.send(xml);
  } catch (err) {
    res.sendFile(path.join(__dirname, '../frontend/sitemap.xml'));
  }
});

app.get('/category/:slug', async (req, res) => {
  try {
    const rawSlug = Category.slugify(req.params.slug || '');
    if (!rawSlug) {
      return res.sendFile(path.join(__dirname, '../frontend/index.html'));
    }

    let category = null;
    let products = [];

    if (mongoose.connection.readyState === 1) {
      const escapedSlug = rawSlug.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
      category = await Category.findOne({
        $or: [
          { slug: rawSlug },
          { name: new RegExp(`^${escapedSlug.replace(/-/g, '[\\s-]+')}$`, 'i') },
        ],
      }).lean();
      if (!category) {
        const allCats = await Category.find({}).lean();
        category = allCats.find(c => Category.slugify(c.name) === rawSlug) || null;
      }
      if (category) {
        const nameRegex = new RegExp(`^${String(category.name).replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&')}$`, 'i');
        products = await Product.find({
          active: { $ne: false },
          $or: [
            { categories: category._id },
            { categoryNames: nameRegex },
            { category: nameRegex },
          ],
        }).sort({ createdAt: -1 }).limit(50).lean();
      }
    }

    if (!category && rawSlug === 'kumari-special') {
      category = KUMARI_SPECIAL_DEFAULTS;
    }

    const indexPath = path.join(__dirname, '../frontend/index.html');
    let html = fs.readFileSync(indexPath, 'utf8');

    const slug = category ? (category.slug || Category.slugify(category.name)) : rawSlug;
    const isKumari = slug === 'kumari-special';
    const internalName = category?.name || (isKumari ? 'Kumari Special' : rawSlug.replace(/-/g, ' ').replace(/\b\w/g, ch => ch.toUpperCase()));
    const heading = category?.displayHeading || (isKumari ? 'Kanyakumari Special' : internalName);
    const title = category?.seoTitle || (isKumari ? KUMARI_SPECIAL_DEFAULTS.seoTitle : `${internalName} Snacks | Swamy Bakery`);
    const desc = category?.seoDescription || (isKumari
      ? KUMARI_SPECIAL_DEFAULTS.seoDescription
      : `Order authentic fresh ${internalName} online from Swamy Bakery in Neyyoor & Monday Market, Kanyakumari.`);
    const canonical = `${SITE_ORIGIN}/category/${slug}`;
    const ogImage = toAbsoluteUrl(category?.image || (isKumari ? '/assets/hero-kanyakumari.webp' : '/logo.png'));

    const breadcrumbSchema = {
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Home', item: `${SITE_ORIGIN}/` },
        { '@type': 'ListItem', position: 2, name: 'Shop', item: `${SITE_ORIGIN}/shop` },
        { '@type': 'ListItem', position: 3, name: heading, item: canonical },
      ],
    };

    const collectionSchema = {
      '@context': 'https://schema.org',
      '@type': 'CollectionPage',
      '@id': `${canonical}#collection`,
      url: canonical,
      name: heading,
      alternateName: internalName,
      description: desc,
      isPartOf: { '@id': `${SITE_ORIGIN}/#website` },
      mainEntity: {
        '@type': 'ItemList',
        name: `${heading} (${internalName})`,
        numberOfItems: products.length,
        itemListElement: products.map((p, idx) => ({
          '@type': 'ListItem',
          position: idx + 1,
          item: {
            '@type': 'Product',
            name: p.name,
            description: p.description || desc,
            image: toAbsoluteUrl(p.image),
            brand: { '@type': 'Brand', name: 'Swamy Bakery' },
            category: internalName,
            offers: {
              '@type': 'Offer',
              priceCurrency: 'INR',
              price: Math.round(((p.pricePerKg || p.price || 0) / 1000) * 250),
              availability: Number(p.stock ?? 10) > 0 ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock',
              url: `${SITE_ORIGIN}/#product-${p._id}`,
            },
          },
        })),
      },
    };

    const jsonLdBlock = `<script type="application/ld+json" id="dynamicCategorySchema">${JSON.stringify([breadcrumbSchema, collectionSchema]).replace(/</g, '\\u003c')}</script>`;

    html = html
      .replace(/<title>[\s\S]*?<\/title>/i, `<title>${escapeHtmlAttr(title)}</title>`)
      .replace(/<meta\s+name="description"\s+content="[^"]*"\s*\/?>/i, `<meta name="description" content="${escapeHtmlAttr(desc)}"/>`)
      .replace(/<link\s+rel="canonical"\s+id="seoCanonical"\s+href="[^"]*"\s*\/?>/i, `<link rel="canonical" id="seoCanonical" href="${escapeHtmlAttr(canonical)}" />`)
      .replace(/<meta\s+property="og:title"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:title" content="${escapeHtmlAttr(title)}" />`)
      .replace(/<meta\s+property="og:description"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:description" content="${escapeHtmlAttr(desc)}" />`)
      .replace(/<meta\s+property="og:image"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:image" content="${escapeHtmlAttr(ogImage)}" />`)
      .replace(/<meta\s+property="og:url"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:url" content="${escapeHtmlAttr(canonical)}" />`)
      .replace(/<meta\s+name="twitter:title"\s+content="[^"]*"\s*\/?>/i, `<meta name="twitter:title" content="${escapeHtmlAttr(title)}" />`)
      .replace(/<\/head>/i, `  ${jsonLdBlock}\n</head>`);

    res.set('Content-Type', 'text/html; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=30');
    res.send(html);
  } catch (err) {
    res.sendFile(path.join(__dirname, '../frontend/index.html'));
  }
});

// ─── Serve Frontend ───────────────────────────────────────────
// Serve /sw.js with strict no-cache so browsers immediately receive SW updates
app.get('/sw.js', (req, res) => {
  res.set('Content-Type', 'application/javascript; charset=utf-8');
  res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(__dirname, '../frontend/sw.js'));
});
app.use('/assets', express.static(path.join(__dirname, '../frontend/assets'), { maxAge: '30d', immutable: true }));
app.use(express.static(path.join(__dirname, '../frontend'), { maxAge: 0 }));

// ─── 404 Handler for API only, otherwise serve index.html ─────
app.use('/api', (req, res) => {
  res.status(404).json({ success: false, message: 'Route not found' });
});

// ─── Dedicated Admin PWA Routes (Isolated Scope: /admin/) ─────
app.get('/admin/manifest.webmanifest', (req, res) => {
  res.set('Content-Type', 'application/manifest+json');
  res.set('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, '../frontend/admin-manifest.webmanifest'));
});

app.get('/admin/sw.js', (req, res) => {
  res.set('Content-Type', 'application/javascript; charset=utf-8');
  res.set('Cache-Control', 'no-cache');
  res.set('Service-Worker-Allowed', '/admin/');
  res.sendFile(path.join(__dirname, '../frontend/admin-sw.js'));
});

app.get(['/admin', '/admin/'], (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, '../frontend/admin.html'));
});

app.use((req, res) => {
  res.sendFile(path.join(__dirname, '../frontend/index.html'));
});

// ─── Global Error Handler ─────────────────────────────────────
app.use((err, req, res, next) => {
  console.error(err.message);
  const status = err.statusCode || 500;
  const message = process.env.NODE_ENV === 'production' && status >= 500
    ? 'Internal server error'
    : (err.message || 'Internal server error');
  res.status(status).json({ success: false, message });
});

process.on('unhandledRejection', (err) => {
  console.error('Unhandled Promise Rejection:', err?.message || err);
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err?.message || err);
});

// ─── Start ────────────────────────────────────────────────────
if (require.main === module) {
  (async () => {
    const dbConnected = await connectDB();
    if (!dbConnected && !_reconnectTimer) {
      _reconnectTimer = setTimeout(async () => {
        _reconnectTimer = null;
        if (mongoose.connection.readyState === 0) await connectDB();
      }, 10000);
    }
    app.listen(PORT, () => {
      if (dbConnected) {
        console.log(`🍰 Swamy Bakery API ready at http://localhost:${PORT} (MongoDB connected)`);
      } else {
        console.warn(`⚠️ Swamy Bakery API listening at http://localhost:${PORT} in degraded mode (MongoDB disconnected — retrying in 10s)`);
      }
      const { startReconciliationWorker } = require('./services/reconciliation');
      startReconciliationWorker();
    });
  })();
}

module.exports = app;