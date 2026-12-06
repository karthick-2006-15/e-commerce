// Backward-compatible re-export so existing imports (`require('../services/email')`)
// share the exact same singleton module state as `backend/services/emailService.js`.
module.exports = require('./emailService');
