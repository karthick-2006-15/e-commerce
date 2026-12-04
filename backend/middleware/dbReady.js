const mongoose = require('mongoose');

/**
 * Fast-fail middleware that returns HTTP 503 when MongoDB is not connected,
 * preventing 10-second Mongoose buffering timeouts.
 */
function requireDb(req, res, next) {
  if (mongoose.connection.readyState !== 1) {
    return res.status(503).json({
      success: false,
      message: 'Database service temporarily unavailable. Please try again shortly.',
    });
  }
  next();
}

module.exports = requireDb;
