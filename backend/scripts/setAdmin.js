/**
 * Secure CLI utility to create or update the Swamy Bakery Admin account (email + password).
 * Usage: node backend/scripts/setAdmin.js <your-gmail@gmail.com> <NewStrongPassword>
 */
const path = require('path');
const dns = require('dns');
const bcrypt = require('bcryptjs');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const mongoose = require('mongoose');
const User = require('../models/User');

if (dns.getServers().every(s => s === '127.0.0.1' || s === '::1')) {
  dns.setServers(['8.8.8.8', '1.1.1.1']);
}

const [,, rawEmail, rawPassword] = process.argv;

if (!rawEmail || !rawPassword) {
  console.error('Usage: node backend/scripts/setAdmin.js <admin-email@gmail.com> <NewStrongPassword>');
  process.exit(1);
}

const email = String(rawEmail).trim().toLowerCase();
const password = String(rawPassword);

if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
  console.error('Error: Please enter a valid email address.');
  process.exit(1);
}
if (password.length < 8 || !/[A-Z]/.test(password) || !/[a-z]/.test(password) || !/[0-9]/.test(password)) {
  console.error('Error: Password must be at least 8 characters and include uppercase, lowercase, and a number.');
  process.exit(1);
}

(async () => {
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 5000 });
  const hashedPassword = await bcrypt.hash(password, 12);

  let user = await User.findOne({ email });
  if (user) {
    user.password = hashedPassword;
    user.role = 'admin';
    user.mustChangePassword = false;
    user.tokenVersion = (user.tokenVersion || 0) + 1;
    await user.save();
    console.log(`Updated existing account "${email}" as Admin with new password.`);
  } else {
    await User.create({
      name: 'Swamy Bakery Admin',
      email,
      phone: '9080729355',
      password: hashedPassword,
      role: 'admin',
      mustChangePassword: false,
    });
    console.log(`Created new Admin account "${email}".`);
  }

  await mongoose.connection.close();
  process.exit(0);
})().catch((err) => {
  console.error('Failed to set admin credentials:', err.message);
  process.exit(1);
});
