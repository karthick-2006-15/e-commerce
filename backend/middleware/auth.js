const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const User = require('../models/User');
const { logSecurityEvent } = require('../services/securityLogger');

const auth = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ success: false, message: 'No token provided' });
    }
    const token = authHeader.split(' ')[1];
    const decoded = jwt.verify(token, process.env.JWT_SECRET);

    // Enforce session invalidation after password change/reset when DB is connected
    if (decoded.tv !== undefined && mongoose.connection.readyState === 1) {
      const user = await User.findById(decoded.id, 'tokenVersion').lean();
      if (!user || (user.tokenVersion || 0) !== decoded.tv) {
        return res.status(401).json({ success: false, message: 'Session expired. Please log in again.' });
      }
    }

    req.user = decoded;
    next();
  } catch (err) {
    res.status(401).json({ success: false, message: 'Invalid or expired token' });
  }
};

const isAdmin = (req, res, next) => {
  if (req.user && req.user.role === 'admin') {
    next();
  } else {
    logSecurityEvent({ type: 'unauthorized_admin_attempt', severity: 'critical', req, detail: 'Non-admin attempted admin access' });
    res.status(403).json({ success: false, message: 'Access denied. Admin only.' });
  }
};

const optionalAuth = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.split(' ')[1];
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      if (decoded.tv !== undefined && mongoose.connection.readyState === 1) {
        const user = await User.findById(decoded.id, 'tokenVersion').lean();
        if (!user || (user.tokenVersion || 0) !== decoded.tv) {
          return next();
        }
      }
      req.user = decoded;
    }
  } catch (err) {}
  next();
};

module.exports = { auth, optionalAuth, isAdmin };
