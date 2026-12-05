const nodemailer = require('nodemailer');

let _customTestSender = null;

function setEmailTransportForTest(fn) {
  _customTestSender = typeof fn === 'function' ? fn : null;
}

function getSmtpConfig() {
  const host = (process.env.SMTP_HOST || '').trim();
  const port = Number(process.env.SMTP_PORT || 587);
  const user = (process.env.SMTP_USER || '').trim();
  const pass = (process.env.SMTP_PASSWORD || '').trim();
  const from = (process.env.EMAIL_FROM || user || 'Swamy Bakery <no-reply@swamybakery.in>').trim();
  return { host, port, user, pass, from, configured: Boolean(host && user && pass) };
}

function createTransporter() {
  const cfg = getSmtpConfig();
  if (!cfg.configured) return null;
  return nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.port === 465,
    auth: { user: cfg.user, pass: cfg.pass },
    connectionTimeout: 8000,
    greetingTimeout: 8000,
    socketTimeout: 10000,
  });
}

async function sendMail({ to, subject, html, text }) {
  const cfg = getSmtpConfig();
  if (_customTestSender) {
    return await _customTestSender({ to, from: cfg.from, subject, html, text });
  }
  const transporter = createTransporter();
  if (!transporter) {
    return { sent: false, error: 'SMTP email service is not configured' };
  }
  try {
    const info = await transporter.sendMail({
      from: cfg.from,
      to,
      subject,
      text,
      html,
    });
    return { sent: true, messageId: info.messageId };
  } catch (err) {
    return { sent: false, error: err.message || 'Email delivery failed' };
  }
}

function wrapBrandedEmail(title, bodyHtml) {
  return `
    <div style="font-family:'Segoe UI',Arial,sans-serif;background:#FFFCF7;padding:24px;color:#1F2A44">
      <div style="max-width:520px;margin:0 auto;background:#FFFFFF;border:1px solid #E6DEC8;border-radius:16px;overflow:hidden">
        <div style="background:#1F2A44;padding:20px 24px;border-bottom:3px solid #C9962B">
          <div style="font-size:20px;font-weight:700;color:#FFFCF7">Swamy Bakery</div>
          <div style="font-size:12px;color:#F5EEE0;opacity:0.85;margin-top:2px">Authentic Indian Snacks &amp; Sweets · Est. 2000</div>
        </div>
        <div style="padding:24px">
          <h2 style="margin:0 0 12px;font-size:18px;color:#1F2A44">${title}</h2>
          ${bodyHtml}
          <hr style="border:none;border-top:1px solid #F5EEE0;margin:20px 0"/>
          <p style="font-size:12px;color:#8A8478;margin:0;line-height:1.6">
            Need help? Contact Swamy Bakery Support at
            <a href="mailto:swamybakery3@gmail.com" style="color:#D9480F">swamybakery3@gmail.com</a>
            or call/WhatsApp <strong>+91 90807 29355</strong>.
          </p>
        </div>
      </div>
    </div>`;
}

async function sendPasswordResetOtpEmail({ to, name, otp, expiresMinutes = 5 }) {
  const safeName = String(name || 'Customer').replace(/[<>]/g, '');
  const subject = 'Swamy Bakery — Your Password Reset Verification Code';
  const text = `Hi ${safeName},\n\nYour Swamy Bakery password reset code is: ${otp}\n\nThis code expires in ${expiresMinutes} minutes and can only be used once.\n\nIf you did not request a password reset, please ignore this email or contact swamybakery3@gmail.com (+91 90807 29355).`;
  const html = wrapBrandedEmail('Password Reset Verification Code', `
    <p style="font-size:14px;line-height:1.6;margin:0 0 14px">Hi <strong>${safeName}</strong>,</p>
    <p style="font-size:14px;line-height:1.6;margin:0 0 16px">Use the verification code below to reset your Swamy Bakery account password:</p>
    <div style="background:#F5EEE0;border:1.5px dashed #C9962B;border-radius:12px;padding:16px;text-align:center;margin:0 0 16px">
      <div style="font-size:28px;font-weight:800;letter-spacing:8px;color:#1F2A44;font-family:monospace">${otp}</div>
    </div>
    <p style="font-size:13px;color:#5B554C;margin:0 0 10px">This code expires in <strong>${expiresMinutes} minutes</strong> and can only be used once.</p>
    <p style="font-size:12px;color:#C92A2A;background:#FFF5F5;padding:10px 12px;border-radius:8px;margin:0">
      <strong>Security Warning:</strong> Never share this code with anyone. Swamy Bakery will never ask for your password or OTP over phone or WhatsApp.
    </p>
  `);
  return sendMail({ to, subject, html, text });
}

async function sendPasswordChangedEmail({ to, name, action = 'changed' }) {
  const safeName = String(name || 'Customer').replace(/[<>]/g, '');
  const label = action === 'reset' ? 'reset' : 'changed';
  const subject = `Swamy Bakery — Your Password Was ${label === 'reset' ? 'Reset' : 'Changed'}`;
  const text = `Hi ${safeName},\n\nThis is a confirmation that your Swamy Bakery account password was successfully ${label}.\n\nAll previous sessions have been signed out for your security. If you did not make this change, please contact us immediately at swamybakery3@gmail.com or +91 90807 29355.`;
  const html = wrapBrandedEmail('Password Security Confirmation', `
    <p style="font-size:14px;line-height:1.6;margin:0 0 12px">Hi <strong>${safeName}</strong>,</p>
    <p style="font-size:14px;line-height:1.6;margin:0 0 14px">Your Swamy Bakery account password was successfully <strong>${label}</strong>.</p>
    <p style="font-size:13px;color:#5B554C;line-height:1.6;margin:0 0 12px">For your protection, existing login sessions have been invalidated. Please sign in using your new password.</p>
    <p style="font-size:12px;color:#C92A2A;background:#FFF5F5;padding:10px 12px;border-radius:8px;margin:0">
      If you did not perform this action, contact Swamy Bakery immediately at <strong>swamybakery3@gmail.com</strong> or <strong>+91 90807 29355</strong>.
    </p>
  `);
  return sendMail({ to, subject, html, text });
}

module.exports = {
  getSmtpConfig,
  sendMail,
  sendPasswordResetOtpEmail,
  sendPasswordChangedEmail,
  setEmailTransportForTest,
};
