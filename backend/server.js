const fs        = require('fs');
const crypto    = require('crypto');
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

const { canonicalHostRedirect, registerSeoRoutes, renderNotFoundPage } = require('./services/seo');
app.use(canonicalHostRedirect);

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
      scriptSrc: ["'self'", "'unsafe-inline'", "https://checkout.razorpay.com", "https://cdn.razorpay.com", "https://unpkg.com", "https://cdn.jsdelivr.net"],
      scriptSrcAttr: ["'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com", "https://unpkg.com", "https://cdn.jsdelivr.net"],
      fontSrc: ["'self'", "https://fonts.gstatic.com", "https://unpkg.com", "https://cdn.jsdelivr.net", "data:"],
      imgSrc: [
        "'self'",
        "data:",
        "blob:",
        "https://res.cloudinary.com",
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
        "https://cdn.razorpay.com",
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
    .map(o => o.trim().replace(/\/+$/, ''))
    .filter(Boolean),
  ...devOrigins,
  ...[process.env.RENDER_EXTERNAL_URL, process.env.FLARELAX_URL, process.env.APP_URL, process.env.PUBLIC_URL]
    .filter(Boolean)
    .map(o => String(o).trim().replace(/\/+$/, '')),
];
app.use(cors((req, cb) => {
  const rawOrigin = req.headers.origin;
  if (!rawOrigin) {
    return cb(null, { origin: true, exposedHeaders: ['X-Request-Id'] });
  }
  const cleanOrigin = String(rawOrigin).trim().replace(/\/+$/, '');
  const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
  const reqProto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim().toLowerCase();
  const isSameOrigin = Boolean(reqHost) && (
    cleanOrigin.toLowerCase() === `${reqProto}://${reqHost}` ||
    cleanOrigin.toLowerCase() === `https://${reqHost}`
  );
  if (isSameOrigin || allowedOrigins.includes(cleanOrigin)) {
    return cb(null, { origin: true, exposedHeaders: ['X-Request-Id'] });
  }
  const corsErr = new Error('Not allowed by CORS');
  corsErr.statusCode = 403;
  return cb(corsErr);
}));
app.use(express.json({
  limit: '5mb',
  verify: (req, res, buf) => { req.rawBody = buf; }
}));
app.use(mongoSanitize());
app.use(morgan('dev'));

// ─── Persistent Media Asset Route (before API rate limiters) ─
const { mediaRouter, serveMediaFilename } = require('./routes/media');
app.use('/api/media', mediaRouter);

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
      connectTimeoutMS: 10000,
      socketTimeoutMS: 20000,
      heartbeatFrequencyMS: 10000,
      maxPoolSize: 25,
      minPoolSize: 2,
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

// ─── SEO Dynamic Sitemap, Merchant Feed, Product/Category/Guide SSR ──
registerSeoRoutes(app);

// ─── Serve Frontend ───────────────────────────────────────────
// Serve /sw.js with strict no-cache so browsers immediately receive SW updates
app.get('/sw.js', (req, res) => {
  res.set('Content-Type', 'application/javascript; charset=utf-8');
  res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(__dirname, '../frontend/sw.js'));
});
app.use('/vendor', express.static(path.join(__dirname, '../frontend/vendor'), { maxAge: '365d', immutable: true }));
app.use('/assets', express.static(path.join(__dirname, '../frontend/assets'), { maxAge: '30d', immutable: true }));
// Persistent MongoDB MediaAsset fallback for any /assets/products/:filename missing from ephemeral Render disk
app.get('/assets/products/:filename', (req, res) => serveMediaFilename(req.params.filename, req, res));
app.use(express.static(path.join(__dirname, '../frontend'), {
  maxAge: 0,
  setHeaders: (res, filePath) => {
    const reqUrl = String(res.req?.originalUrl || res.req?.url || '');
    if (/\.(js|css)$/i.test(filePath) && /[?&]v=\d+/i.test(reqUrl)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    } else if (/\.(webp|png|jpg|jpeg|svg|ico)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=604800');
    }
  },
}));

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
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.sendFile(path.join(__dirname, '../frontend/admin.html'));
});

app.use((req, res) => {
  res.status(404).set('Content-Type', 'text/html; charset=utf-8').send(renderNotFoundPage());
});

// ─── Global Error Handler ─────────────────────────────────────
function redactSensitiveLogText(text) {
  let out = String(text || '');
  for (const envKey of ['BREVO_API_KEY', 'SMTP_PASSWORD', 'JWT_SECRET', 'MONGO_URI', 'MONGODB_URI', 'RAZORPAY_KEY_SECRET', 'SHIPROCKET_PASSWORD']) {
    const val = process.env[envKey];
    if (val && val.length >= 4) {
      out = out.split(val).join('[REDACTED]');
    }
  }
  return out
    .replace(/xkeysib-[A-Za-z0-9_-]+/gi, '[REDACTED_KEY]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[REDACTED_EMAIL]')
    .replace(/\b\d{6}\b/g, '[REDACTED_OTP]')
    .replace(/(AUTH\s+(?:PLAIN|LOGIN)\s+)[^\s\r\n]+/gi, '$1[REDACTED]');
}

app.use((err, req, res, next) => {
  const existingId = res.getHeader('X-Request-Id') || req.headers['x-request-id'];
  const requestId = (typeof existingId === 'string' && existingId.trim()) ? existingId.trim() : crypto.randomUUID();
  res.setHeader('X-Request-Id', requestId);

  const status = err.statusCode || 500;
  const safeMsg = redactSensitiveLogText(err?.message || 'Internal server error');
  const logEntry = {
    requestId,
    method: req.method,
    path: req.originalUrl || req.path,
    status,
    errorName: err?.name || 'Error',
    errorCode: err?.code || null,
    message: safeMsg,
    ...(status >= 500 && err?.stack ? { stack: redactSensitiveLogText(err.stack) } : {}),
  };
  console.error('[server:error]', JSON.stringify(logEntry));

  const message = process.env.NODE_ENV === 'production' && status >= 500
    ? 'Internal server error'
    : (err.message || 'Internal server error');
  res.status(status).json({ success: false, requestId, message });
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
      const { verifyEmailConnection } = require('./services/emailService');
      verifyEmailConnection().then((emailStatus) => {
        if (emailStatus.ok) {
          if (emailStatus.provider === 'brevo') {
            console.log(`📧 Email service verified (provider=brevo, HTTPS API, ${emailStatus.durationMs}ms)`);
          } else {
            console.log(`📧 Email service verified (provider=smtp, ${emailStatus.host}:${emailStatus.port}, secure=${emailStatus.secure})`);
          }
        } else if (!emailStatus.configured) {
          console.warn('⚠️ Email service is not configured (set BREVO_API_KEY + EMAIL_FROM, or SMTP_* env vars)');
        } else {
          console.warn(`⚠️ Email service temporarily unavailable (provider=${emailStatus.provider || 'unknown'}, ${emailStatus.errorCode}): ${emailStatus.error}`);
        }
      }).catch(() => {});
    });
  })();
}

module.exports = app;