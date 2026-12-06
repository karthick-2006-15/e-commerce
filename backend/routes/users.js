// routes/users.js — MongoDB version
const express    = require('express');
const userRouter = express.Router();
const bcrypt     = require('bcryptjs');
const crypto     = require('crypto');
const jwt        = require('jsonwebtoken');
const User       = require('../models/User');
const Order      = require('../models/Order');
const { auth, isAdmin } = require('../middleware/auth');
const requireDb = require('../middleware/dbReady');
const { logSecurityEvent } = require('../services/securityLogger');
const { sendPasswordResetOtpEmail, sendPasswordChangedEmail } = require('../services/emailService');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const OTP_EXPIRY_MS = 5 * 60 * 1000;        // 5 minutes
const OTP_RESEND_COOLDOWN_MS = 60 * 1000;   // 60 seconds
const OTP_MAX_ATTEMPTS = 5;
const RESET_TOKEN_EXPIRY_MS = 10 * 60 * 1000; // 10 minutes
const GENERIC_FORGOT_MSG = 'If an account exists with this email, a verification code will be sent.';

const COMMON_WEAK_PASSWORDS = new Set([
  'password1', 'password123', 'qwerty123', '12345678', '123456789',
  'admin123', 'admin1234', 'welcome1', 'welcome123', 'swamy123',
  'swamybakery', 'abc12345', 'letmein1', 'iloveyou1', 'passw0rd',
]);

function validatePasswordStrength(password) {
  const pw = String(password || '');
  if (pw.length < 8) return 'Password must be at least 8 characters long';
  if (pw.length > 128) return 'Password must be at most 128 characters long';
  if (!/[A-Z]/.test(pw)) return 'Password must include at least one uppercase letter';
  if (!/[a-z]/.test(pw)) return 'Password must include at least one lowercase letter';
  if (!/\d/.test(pw)) return 'Password must include at least one number';
  if (COMMON_WEAK_PASSWORDS.has(pw.toLowerCase())) return 'This password is too common. Please choose a stronger password';
  return null;
}

function hashSecret(value) {
  const secret = process.env.JWT_SECRET || 'swamy-otp-fallback';
  return crypto.createHmac('sha256', secret).update(String(value)).digest('hex');
}

function timingSafeHexEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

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
    const mongoose = require('mongoose');
    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({ success: false, message: 'Database service temporarily unavailable. Please try again shortly.' });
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
      { id: user._id, email: user.email, role: user.role, tv: user.tokenVersion || 0 },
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
    if (!email || !password || typeof email !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ success: false, message: 'Email and password are required' });
    }
    const mongoose = require('mongoose');
    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({ success: false, message: 'Database service temporarily unavailable. Please try again shortly.' });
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
      { id: user._id, email: user.email, role: user.role, tv: user.tokenVersion || 0 },
      process.env.JWT_SECRET,
      { expiresIn: user.role === 'admin' ? '12h' : '7d' }
    );

    res.json({
      success: true,
      token,
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        role: user.role,
        mustChangePassword: Boolean(user.mustChangePassword),
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── FORGOT PASSWORD (Request 6-digit OTP) ────────────────────
userRouter.post('/forgot-password', requireDb, async (req, res) => {
  try {
    const rawEmail = req.body?.email;
    if (!rawEmail || typeof rawEmail !== 'string' || !EMAIL_RE.test(rawEmail.trim().toLowerCase())) {
      return res.status(400).json({ success: false, message: 'Please provide a valid email address' });
    }
    const cleanEmail = rawEmail.trim().toLowerCase();
    const user = await User.findOne({ email: cleanEmail });

    // Generic response for unregistered emails (prevents account enumeration)
    if (!user) {
      return res.json({ success: true, message: GENERIC_FORGOT_MSG });
    }

    const now = Date.now();
    const lastSent = user.passwordReset?.otpSentAt ? new Date(user.passwordReset.otpSentAt).getTime() : 0;
    if (lastSent && now - lastSent < OTP_RESEND_COOLDOWN_MS) {
      const retryAfterSeconds = Math.ceil((OTP_RESEND_COOLDOWN_MS - (now - lastSent)) / 1000);
      return res.status(429).json({
        success: false,
        retryAfterSeconds,
        message: `Please wait ${retryAfterSeconds} seconds before requesting a new code.`,
      });
    }

    const otp = String(crypto.randomInt(100000, 1000000));
    user.passwordReset = {
      otpHash:             hashSecret(`${cleanEmail}:${otp}`),
      otpExpiresAt:        new Date(now + OTP_EXPIRY_MS),
      otpAttempts:         0,
      otpSentAt:           new Date(now),
      resetTokenHash:      null,
      resetTokenExpiresAt: null,
    };
    await user.save();

    const mailRes = await sendPasswordResetOtpEmail({
      to: user.email,
      name: user.name,
      otp,
      expiresMinutes: 5,
    });

    if (!mailRes.sent) {
      user.passwordReset = {
        otpHash: null, otpExpiresAt: null, otpAttempts: 0, otpSentAt: null,
        resetTokenHash: null, resetTokenExpiresAt: null,
      };
      await user.save();
      return res.status(503).json({
        success: false,
        message: 'Email delivery service is temporarily unavailable. Please try again shortly or contact support.',
      });
    }

    res.json({ success: true, message: GENERIC_FORGOT_MSG, cooldownSeconds: 60 });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Could not process password recovery request' });
  }
});

// ── VERIFY RESET OTP ──────────────────────────────────────────
userRouter.post('/verify-reset-otp', requireDb, async (req, res) => {
  try {
    const rawEmail = req.body?.email;
    const rawOtp = req.body?.otp;
    if (!rawEmail || typeof rawEmail !== 'string' || !EMAIL_RE.test(rawEmail.trim().toLowerCase())) {
      return res.status(400).json({ success: false, message: 'Valid email is required' });
    }
    const cleanOtp = String(rawOtp || '').trim();
    if (!/^\d{6}$/.test(cleanOtp)) {
      return res.status(400).json({ success: false, message: 'Please enter a valid 6-digit verification code' });
    }

    const cleanEmail = rawEmail.trim().toLowerCase();
    const user = await User.findOne({ email: cleanEmail });
    if (!user || !user.passwordReset?.otpHash || !user.passwordReset?.otpExpiresAt) {
      return res.status(400).json({ success: false, message: 'Invalid or expired verification code' });
    }

    if (new Date(user.passwordReset.otpExpiresAt).getTime() < Date.now()) {
      user.passwordReset.otpHash = null;
      user.passwordReset.otpExpiresAt = null;
      await user.save();
      return res.status(400).json({ success: false, message: 'Verification code has expired. Please request a new code.' });
    }

    if ((user.passwordReset.otpAttempts || 0) >= OTP_MAX_ATTEMPTS) {
      user.passwordReset.otpHash = null;
      user.passwordReset.otpExpiresAt = null;
      await user.save();
      return res.status(429).json({ success: false, message: 'Too many failed attempts. Please request a new code.' });
    }

    const expectedHash = hashSecret(`${cleanEmail}:${cleanOtp}`);
    if (!timingSafeHexEqual(user.passwordReset.otpHash, expectedHash)) {
      user.passwordReset.otpAttempts = (user.passwordReset.otpAttempts || 0) + 1;
      const exhausted = user.passwordReset.otpAttempts >= OTP_MAX_ATTEMPTS;
      if (exhausted) {
        user.passwordReset.otpHash = null;
        user.passwordReset.otpExpiresAt = null;
      }
      await user.save();
      return res.status(exhausted ? 429 : 400).json({
        success: false,
        message: exhausted
          ? 'Too many failed attempts. Please request a new code.'
          : 'Invalid verification code. Please try again.',
      });
    }

    // OTP verified — issue single-use reset token and clear OTP immediately
    const resetToken = crypto.randomBytes(32).toString('hex');
    user.passwordReset.otpHash = null;
    user.passwordReset.otpExpiresAt = null;
    user.passwordReset.otpAttempts = 0;
    user.passwordReset.resetTokenHash = hashSecret(`${cleanEmail}:${resetToken}`);
    user.passwordReset.resetTokenExpiresAt = new Date(Date.now() + RESET_TOKEN_EXPIRY_MS);
    await user.save();

    res.json({ success: true, resetToken, message: 'Verification code confirmed. You may now set a new password.' });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Could not verify code' });
  }
});

// ── RESET PASSWORD ────────────────────────────────────────────
userRouter.post('/reset-password', requireDb, async (req, res) => {
  try {
    const { email, resetToken, newPassword, confirmPassword } = req.body || {};
    if (!email || typeof email !== 'string' || !EMAIL_RE.test(email.trim().toLowerCase())) {
      return res.status(400).json({ success: false, message: 'Valid email is required' });
    }
    if (!resetToken || typeof resetToken !== 'string') {
      return res.status(400).json({ success: false, message: 'Valid reset session token is required' });
    }
    if (confirmPassword !== undefined && String(newPassword) !== String(confirmPassword)) {
      return res.status(400).json({ success: false, message: 'New password and confirmation do not match' });
    }
    const strengthErr = validatePasswordStrength(newPassword);
    if (strengthErr) {
      return res.status(400).json({ success: false, message: strengthErr });
    }

    const cleanEmail = email.trim().toLowerCase();
    const user = await User.findOne({ email: cleanEmail });
    if (!user || !user.passwordReset?.resetTokenHash || !user.passwordReset?.resetTokenExpiresAt) {
      return res.status(400).json({ success: false, message: 'Invalid or expired reset session. Please request a new code.' });
    }
    if (new Date(user.passwordReset.resetTokenExpiresAt).getTime() < Date.now()) {
      user.passwordReset.resetTokenHash = null;
      user.passwordReset.resetTokenExpiresAt = null;
      await user.save();
      return res.status(400).json({ success: false, message: 'Reset session expired. Please request a new code.' });
    }

    const expectedHash = hashSecret(`${cleanEmail}:${resetToken}`);
    if (!timingSafeHexEqual(user.passwordReset.resetTokenHash, expectedHash)) {
      return res.status(400).json({ success: false, message: 'Invalid or expired reset session' });
    }

    const sameAsOld = await bcrypt.compare(String(newPassword), user.password);
    if (sameAsOld) {
      return res.status(400).json({ success: false, message: 'New password must be different from your current password' });
    }

    user.password = await bcrypt.hash(String(newPassword), 12);
    user.tokenVersion = (user.tokenVersion || 0) + 1;
    user.passwordChangedAt = new Date();
    user.mustChangePassword = false;
    user.passwordReset = {
      otpHash: null, otpExpiresAt: null, otpAttempts: 0, otpSentAt: null,
      resetTokenHash: null, resetTokenExpiresAt: null,
    };
    await user.save();

    sendPasswordChangedEmail({ to: user.email, name: user.name, action: 'reset' }).catch(() => {});
    res.json({ success: true, message: 'Password reset successfully. Please log in with your new password.' });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Could not reset password' });
  }
});

// ── CHANGE PASSWORD (authenticated) ─────────────────────────
userRouter.post('/change-password', auth, requireDb, async (req, res) => {
  try {
    const { currentPassword, newPassword, confirmPassword } = req.body || {};
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ success: false, message: 'Current password and new password are required' });
    }
    if (confirmPassword !== undefined && String(newPassword) !== String(confirmPassword)) {
      return res.status(400).json({ success: false, message: 'New password and confirmation do not match' });
    }
    const strengthErr = validatePasswordStrength(newPassword);
    if (strengthErr) {
      return res.status(400).json({ success: false, message: strengthErr });
    }

    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    const isMatch = await bcrypt.compare(String(currentPassword), user.password);
    if (!isMatch) {
      logSecurityEvent({ type: 'failed_login', severity: 'warning', req, userId: user._id, detail: 'Invalid current password on password change' });
      return res.status(401).json({ success: false, message: 'Current password is incorrect' });
    }

    const sameAsCurrent = await bcrypt.compare(String(newPassword), user.password);
    if (sameAsCurrent) {
      return res.status(400).json({ success: false, message: 'New password must be different from your current password' });
    }

    user.password = await bcrypt.hash(String(newPassword), 12);
    user.tokenVersion = (user.tokenVersion || 0) + 1;
    user.passwordChangedAt = new Date();
    user.mustChangePassword = false;
    await user.save();

    logSecurityEvent({ type: 'admin_action', severity: 'info', req, userId: user._id, detail: 'Password changed' });
    sendPasswordChangedEmail({ to: user.email, name: user.name, action: 'changed' }).catch(() => {});
    res.json({
      success: true,
      requireReauth: true,
      message: 'Password updated successfully. Please log in again with your new password.',
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── SAVED ADDRESSES (Authenticated, Ownership-Enforced) ──────
function validateSavedAddressPayload(body) {
  const name    = String(body?.name || '').trim();
  const phone   = String(body?.phone || '').replace(/\D/g, '');
  const house   = String(body?.house || '').trim();
  const street  = String(body?.street || '').trim();
  const area    = String(body?.area || '').trim();
  const city    = String(body?.city || '').trim();
  const state   = String(body?.state || '').trim();
  const pincode = String(body?.pincode || '').replace(/\D/g, '');
  const landmark = String(body?.landmark || '').trim();

  if (!name) return { error: 'Customer name is required' };
  if (!/^[6-9]\d{9}$/.test(phone) && !/^\d{10}$/.test(phone)) return { error: 'Valid 10-digit Indian mobile number is required' };
  if (!street && !house) return { error: 'House/building number or street is required' };
  if (!city) return { error: 'City is required' };
  if (!state) return { error: 'State is required' };
  if (!/^\d{6}$/.test(pincode)) return { error: 'Valid 6-digit Indian pincode is required' };

  const lat = body?.lat !== undefined && body?.lat !== null && body?.lat !== '' ? Number(body.lat) : null;
  const lng = body?.lng !== undefined && body?.lng !== null && body?.lng !== '' ? Number(body.lng) : null;

  return {
    data: {
      name,
      phone,
      house,
      street: street || house,
      area,
      city,
      state,
      pincode,
      landmark,
      lat: Number.isFinite(lat) ? lat : null,
      lng: Number.isFinite(lng) ? lng : null,
      isDefault: Boolean(body?.isDefault),
    }
  };
}

userRouter.get('/addresses', auth, requireDb, async (req, res) => {
  try {
    const user = await User.findById(req.user.id, 'addresses').lean();
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    res.json({ success: true, addresses: user.addresses || [] });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

userRouter.post('/addresses', auth, requireDb, async (req, res) => {
  try {
    const { data, error } = validateSavedAddressPayload(req.body);
    if (error) return res.status(400).json({ success: false, message: error });

    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    if ((user.addresses || []).length >= 10) {
      return res.status(400).json({ success: false, message: 'Maximum of 10 saved addresses allowed' });
    }

    if (data.isDefault || user.addresses.length === 0) {
      user.addresses.forEach(a => { a.isDefault = false; });
      data.isDefault = true;
    }
    user.addresses.push(data);
    await user.save();
    res.status(201).json({ success: true, addresses: user.addresses, address: user.addresses[user.addresses.length - 1] });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

userRouter.put('/addresses/:addressId', auth, requireDb, async (req, res) => {
  try {
    const { data, error } = validateSavedAddressPayload(req.body);
    if (error) return res.status(400).json({ success: false, message: error });

    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    const target = user.addresses.id(req.params.addressId);
    if (!target) return res.status(404).json({ success: false, message: 'Address not found' });

    if (data.isDefault) {
      user.addresses.forEach(a => { a.isDefault = false; });
    }
    Object.assign(target, data);
    await user.save();
    res.json({ success: true, addresses: user.addresses, address: target });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

userRouter.patch('/addresses/:addressId/default', auth, requireDb, async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    const target = user.addresses.id(req.params.addressId);
    if (!target) return res.status(404).json({ success: false, message: 'Address not found' });

    user.addresses.forEach(a => { a.isDefault = String(a._id) === String(target._id); });
    await user.save();
    res.json({ success: true, addresses: user.addresses });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

userRouter.delete('/addresses/:addressId', auth, requireDb, async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    const target = user.addresses.id(req.params.addressId);
    if (!target) return res.status(404).json({ success: false, message: 'Address not found' });

    const wasDefault = Boolean(target.isDefault);
    target.deleteOne();
    if (wasDefault && user.addresses.length > 0) {
      user.addresses[0].isDefault = true;
    }
    await user.save();
    res.json({ success: true, addresses: user.addresses });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── GET ALL USERS (admin, paginated) ──────────────────────────
userRouter.get('/', auth, isAdmin, requireDb, async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const skip = (page - 1) * limit;

    const [users, total, orderCounts] = await Promise.all([
      User.find({}, '-password').sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      User.countDocuments({}),
      Order.aggregate([
        { $match: { userId: { $ne: null }, status: { $ne: 'pending' } } },
        { $group: { _id: '$userId', count: { $sum: 1 } } }
      ])
    ]);
    const countMap = new Map(orderCounts.map(o => [String(o._id), o.count]));
    const enriched = users.map(u => ({ ...u, orders: countMap.get(String(u._id)) || 0 }));
    res.json({
      success: true,
      users: enriched,
      pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = userRouter;
