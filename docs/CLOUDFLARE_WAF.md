# Swamy Bakery — Cloudflare & WAF Production Configuration

## 1. DNS & Origin Protection
- Proxy your custom domain (`swamybakery.in` and `www.swamybakery.in`) through Cloudflare (Orange Cloud **Proxied**) pointing to your Render Web Service (`<service>.onrender.com`).
- Set SSL/TLS encryption mode to **Full (strict)**.
- Enable **Always Use HTTPS**, **Automatic HTTPS Rewrites**, and **Minimum TLS Version: TLS 1.2**.

## 2. Critical Webhook Exceptions (MUST CONFIGURE FIRST)
Do **not** challenge or block server-to-server webhooks from Razorpay or Shiprocket:
- Create a **WAF Custom Rule → Skip** for:
  - `(http.request.uri.path eq "/api/payments/webhook")`
  - `(http.request.uri.path eq "/api/shiprocket/webhook")`
- Action: **Skip** (Bot Fight Mode, Managed Challenges, Browser Integrity Check).
- Security is enforced in-app via HMAC-SHA256 (`x-razorpay-signature`) and `x-api-key` (`SHIPROCKET_WEBHOOK_TOKEN`).

## 3. DDoS, Bot & Rate-Limiting Rules
- **DDoS Protection**: Cloudflare Managed DDoS ruleset enabled by default on proxied traffic.
- **Auth Brute-Force Rule**: Rate limit `POST /api/users/login` and `POST /api/users/register` (e.g., > 20 requests / 10 min per IP → Managed Challenge / Block).
- **Admin Path Protection**: Restrict `/admin` and `/api/security/*` via Cloudflare Access (Zero Trust Email OTP) or IP allowlist for store administrators.

## 4. Application-Level Headers (Already Configured in `backend/server.js`)
- `helmet` security headers (`X-Content-Type-Options: nosniff`, `Strict-Transport-Security`, `Referrer-Policy: strict-origin-when-cross-origin`).
- Strict CORS allowlist (`ALLOWED_ORIGINS` + `RENDER_EXTERNAL_URL`).
