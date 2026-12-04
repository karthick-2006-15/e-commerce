const express = require('express');
const router = express.Router();
const SecurityEvent = require('../models/SecurityEvent');
const { auth, isAdmin } = require('../middleware/auth');
const requireDb = require('../middleware/dbReady');

router.get('/events', auth, isAdmin, requireDb, async (req, res) => {
  try {
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '50', 10)));
    const [events, criticalCount, warningCount] = await Promise.all([
      SecurityEvent.find({}).sort({ createdAt: -1 }).limit(limit).lean(),
      SecurityEvent.countDocuments({ severity: 'critical', createdAt: { $gte: new Date(Date.now() - 24 * 3600000) } }),
      SecurityEvent.countDocuments({ severity: 'warning', createdAt: { $gte: new Date(Date.now() - 24 * 3600000) } }),
    ]);
    res.json({ success: true, events, summary24h: { critical: criticalCount, warning: warningCount } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
