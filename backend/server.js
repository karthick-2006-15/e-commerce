const express   = require('express');
const cors      = require('cors');
const dotenv    = require('dotenv');
const mongoose  = require('mongoose');
const morgan    = require('morgan');
const path      = require('path');
const helmet    = require('helmet');
const mongoSanitize = require('express-mongo-sanitize');
const { globalApiLimiter, authLimiter, checkoutLimiter } = require('./middleware/rateLimiters');

dotenv.config();

const app  = express();
const PORT = process.env.PORT || 5000;
app.set('trust proxy', 1);

// ─── Middleware ───────────────────────────────────────────────
app.use(helmet({ 
  contentSecurityPolicy: false,
  crossOriginOpenerPolicy: false,
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
})); // allow popups for Razorpay and Unsplash images

const allowedOrigins = [
  ...(process.env.ALLOWED_ORIGINS || 'http://localhost:5000,http://127.0.0.1:5000,https://swamybakery.in,https://www.swamybakery.in')
    .split(',')
    .map(o => o.trim())
    .filter(Boolean),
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
app.use('/api/payments/create-order', checkoutLimiter);
app.use('/api/orders', (req, res, next) => req.method === 'POST' ? checkoutLimiter(req, res, next) : next());

// ─── Routes (registered ONCE) ────────────────────────────────
const User = require('./models/User');
const bcrypt = require('bcryptjs');

// Auto-create default admin user if none exists
async function setupDefaultAdmin() {
  try {
    const adminExists = await User.findOne({ role: 'admin' });
    if (!adminExists) {
      const hashedPassword = await bcrypt.hash('admin123', 10);
      await User.create({
        name: 'Super Admin',
        email: 'admin@swamybakery.com',
        phone: '9999999999',
        password: hashedPassword,
        role: 'admin'
      });
      console.log('✅ Default Admin created (admin@swamybakery.com / admin123)');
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

// ─── DB Connection ────────────────────────────────────────────
// Workaround for Windows/local setups where Node's c-ares resolver defaults to 127.0.0.1
const dns = require('dns');
const currentDnsServers = dns.getServers();
if (currentDnsServers.length === 0 || currentDnsServers.every(s => s === '127.0.0.1' || s === '::1')) {
  dns.setServers(['8.8.8.8', '1.1.1.1']);
}

mongoose.set('bufferCommands', false);

mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 5000 })
  .then(() => console.log('✅ MongoDB connected'))
  .catch(err => console.error('MongoDB error:', err.message));

// ─── Health Check ─────────────────────────────────────────────
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    db: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected',
    message: 'Swamy Bakery API is running 🍰'
  });
});

app.get('/api/config', (req, res) => {
  try {
    const { getRazorpayConfig } = require('./services/razorpay');
    const { keyId, mode } = getRazorpayConfig();
    res.json({ success: true, razorpayKeyId: keyId, razorpayMode: mode });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ─── Serve Frontend ───────────────────────────────────────────
app.use('/assets', express.static(path.join(__dirname, '../frontend/assets'), { maxAge: '30d', immutable: true }));
app.use(express.static(path.join(__dirname, '../frontend'), { maxAge: 0 }));

// ─── 404 Handler for API only, otherwise serve index.html ─────
app.use('/api', (req, res) => {
  res.status(404).json({ success: false, message: 'Route not found' });
});

app.get('/admin', (req, res) => {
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
  app.listen(PORT, () => {
    console.log(`🍰 Swamy Bakery API running at http://localhost:${PORT}`);
  });
}

module.exports = app;