// routes/users.js — MongoDB version
const express    = require('express');
const userRouter = express.Router();
const bcrypt     = require('bcryptjs');
const jwt        = require('jsonwebtoken');
const User       = require('../models/User');
const Order      = require('../models/Order');
const { auth, isAdmin } = require('../middleware/auth');
const requireDb = require('../middleware/dbReady');
const { logSecurityEvent } = require('../services/securityLogger');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ── REGISTER ─────────────────────────────────────────────────
userRouter.post('/register', async (req, res) => {
  try {
    const { name, email, phone, password } = req.body;
    if (!name || !String(name).trim() || !email || !password) {
      return res.status(400).json({ success: false, message: 'Name, email and password are required' });
    }
    const cleanEmail = String(email).trim().toLowerCase();
    if (!EMAIL_RE.test(cleanEmail)) {
      return res.status(400).json({ success: false, message: 'Please provide a valid email address' });
    }
    if (String(password).length < 6) {
      return res.status(400).json({ success: false, message: 'Password must be at least 6 characters' });
    }

    const existing = await User.findOne({ email: cleanEmail });
    if (existing) {
      return res.status(409).json({ success: false, message: 'Email already registered' });
    }

    const hashedPassword = await bcrypt.hash(String(password), 10);

    const user = await User.create({
      name:     String(name).trim(),
      email:    cleanEmail,
      phone:    phone ? String(phone).trim() : '',
      password: hashedPassword,
    });

    const token = jwt.sign(
      { id: user._id, email: user.email, role: user.role },
      process.env.JWT_SECRET,
      { expiresIn: '7d' }
    );

    res.status(201).json({
      success: true,
      token,
      user: { id: user._id, name: user.name, email: user.email, phone: user.phone, role: user.role }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── LOGIN ─────────────────────────────────────────────────────
userRouter.post('/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ success: false, message: 'Email and password are required' });
    }

    const user = await User.findOne({ email: String(email).trim().toLowerCase() });
    if (!user) {
      logSecurityEvent({ type: 'failed_login', severity: 'warning', req, detail: 'Unknown email login attempt' });
      return res.status(401).json({ success: false, message: 'Invalid email or password' });
    }

    const isMatch = await bcrypt.compare(String(password), user.password);
    if (!isMatch) {
      logSecurityEvent({ type: 'failed_login', severity: 'warning', req, userId: user._id, detail: 'Invalid password' });
      return res.status(401).json({ success: false, message: 'Invalid email or password' });
    }

    const token = jwt.sign(
      { id: user._id, email: user.email, role: user.role },
      process.env.JWT_SECRET,
      { expiresIn: '7d' }
    );

    res.json({
      success: true,
      token,
      user: { id: user._id, name: user.name, email: user.email, phone: user.phone, role: user.role }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── GET ALL USERS (admin) ─────────────────────────────────────
userRouter.get('/', auth, isAdmin, requireDb, async (req, res) => {
  try {
    const [users, orderCounts] = await Promise.all([
      User.find({}, '-password').lean(),
      Order.aggregate([
        { $match: { userId: { $ne: null } } },
        { $group: { _id: '$userId', count: { $sum: 1 } } }
      ])
    ]);
    const countMap = new Map(orderCounts.map(o => [String(o._id), o.count]));
    const enriched = users.map(u => ({ ...u, orders: countMap.get(String(u._id)) || 0 }));
    res.json({ success: true, users: enriched });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = userRouter;
