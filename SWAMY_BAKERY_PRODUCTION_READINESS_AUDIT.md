# Swamy Bakery — Complete Production Audit, Security, SEO & Customer Journey Verification

**Audit Date:** 2026-12-07 (IST) / 2026-12-06 (UTC)  
**Active Live Production URL:** `https://swamybakery.in` (Flarelax — `103.118.182.21`)  
**Audited Live Commit on Production:** `b4f260d` (`feat: optional email checkout, PWA install banner & manifest improvements, and regression tests`)  
**Local Audit Fix Branch State:** 6 targeted backend hardening files + `backend/tests/productionAuditFixes.test.js` (uncommitted locally — awaiting explicit approval before commit/push/deploy)

---

## 1. Executive Summary

Swamy Bakery runs as a monolithic **Node.js + Express (`backend/server.js`)** application serving a **vanilla HTML/CSS/JS Progressive Web App (`frontend/`)** backed by **MongoDB Atlas**, **Razorpay**, **Shiprocket**, **Brevo HTTPS Email API**, and **Web Push (VAPID)** on **Flarelax (`103.118.182.21`)**.

The live storefront (`https://swamybakery.in`) is fast, cleanly structured, SEO-strong across all 26 sitemap URLs, responsive across all 5 tested viewports (`375px`–`1920px`) with zero console errors and zero broken images, and passes **74 / 74** automated non-DB regression tests (`0` failures) with **0 npm production vulnerabilities**.

However, **two external/production configuration blockers** prevent a 100% live-commerce sign-off today:
1. **`BLOCKED` (Critical) — Razorpay Live Risk Engine Whitelist:** Although `https://swamybakery.in/` is marked verified in Razorpay's Dashboard and live order creation (`rzp_live_U8sbQjMcjqtSp3`) succeeds, live payment initiation was blocked by Razorpay's internal risk engine (`payment_risk_check_failed` — *"Payment blocked as website does not match registered website(s)"*, order `order_U8soTh440j6fsm`). Requires Razorpay Support to sync/whitelist `https://swamybakery.in` (and check the trailing `/` mismatch).
2. **`FAIL` (High) — Domain Mismatch (`theswambakery.in`):** The newly announced domain `https://www.theSWAMBakery.in` (`theswambakery.in` / `www.theswambakery.in`, and `theswamybakery.in`) does **not exist in public DNS** (`ENOTFOUND` across Google `8.8.8.8`, Cloudflare `1.1.1.1`, and Quad9 `9.9.9.9`). The active production domain is **`https://swamybakery.in`**.
3. **`FAIL` (High) — Missing `SHIPROCKET_WEBHOOK_TOKEN` in Production:** Live `POST https://swamybakery.in/api/shiprocket/webhook` returns **`503 Service Unavailable — Shiprocket webhook token not configured`**, preventing live courier status webhooks (`Out for Delivery`, `Delivered`, `RTO`) from auto-updating orders until configured in Flarelax + Shiprocket.

### Overall Production Readiness Score: **82% (Conditionally Ready — Blocked on Razorpay Live Risk Whitelist & Shiprocket Webhook Token)**

| Category | Score | Status | Summary |
|---|---:|---|---|
| **Core Commerce** | **95%** | `PASS` | Catalog, variants, cart persistence, `SWAMY10` (₹499 min), ₹79/FREE (₹999+) rules, optional-email checkout, COD disabled — all verified live. |
| **Payments (Razorpay)** | **60%** | `BLOCKED` | Code, Live Key ID, HMAC & webhook secrets verified (`PASS`); live payment initiation blocked externally by Razorpay `payment_risk_check_failed` (`BLOCKED`). |
| **Shipping (Shiprocket)** | **75%** | `FAIL` | Live auth + pincode `629802` serviceability verified (`200 OK`, 3 couriers, 353 ms) & concurrent lock fixed locally; live webhook returns `503` (`SHIPROCKET_WEBHOOK_TOKEN` unset). |
| **Authentication** | **90%** | `PASS` | Bcrypt, JWT TTL (`12h` admin / `7d` user), OTP hashing/cooldown/single-use, `tokenVersion` revocation verified; `optionalAuth` `tv` gap fixed locally. |
| **Email & OTP** | **80%** | `WARNING` | Brevo HTTPS API (port 443) works around Flarelax SMTP blocks (587/465 blocked) and OTP delivery verified; sending from freemail `swamybakery3@gmail.com` with no SPF/DKIM/DMARC on `swamybakery.in`. |
| **Security** | **92%** | `PASS` | `0` npm prod vulnerabilities, Helmet CSP/HSTS/XFO/Referrer-Policy, strict CORS (`403`), RBAC (`401`/`403`), IDOR checks, atomic stock guards; 2 medium/low code hardening fixes applied locally. |
| **SEO** | **86%** | `WARNING` | 26/26 sitemap URLs `200 OK`, single `<h1>`, valid JSON-LD, 8/8 GMC feed items `200 OK`; `api.swamybakery.in/` duplicate HTML & lowercase `mixture` fixed locally; GSC/GA4/GBP `NOT VERIFIED`. |
| **Performance** | **82%** | `WARNING` | Fast TTFB (41–204 ms), gzip compression, WebP heroes; versioned `?v=` CSS/JS `max-age=0` fixed locally; external Lighthouse/CWV & global geo probes `NOT VERIFIED`. |
| **User Experience** | **94%** | `PASS` | Clean mobile (`375px`/`390px`), tablet (`768px`), and desktop (`1366px`/`1920px`) layouts, 0 console errors, 0 broken images, 0 horizontal overflow, smart PWA install banner verified. |
| **Infrastructure** | **70%** | `WARNING` | `swamybakery.in` + SSL + MongoDB Atlas healthy on Flarelax (`103.118.182.21`); `theswambakery.in` missing in DNS (`FAIL`); legacy Render host still active (`WARNING`); `SHIPROCKET_WEBHOOK_TOKEN` missing (`FAIL`). |

*Overall average across the 10 domains: `82.4%` → **82%**. No untested or externally blocked item was given a `PASS`.*

---

## 2. Architecture Discovery

- **Repository Structure:** Single monolith (`package.json` delegates to `backend/package.json`).
- **Backend:** Node.js (`>=18`, production runs Node 22 on Flarelax), Express `4.21.2`, Mongoose `9.5.0`, Helmet `8.2.0`, `express-rate-limit`, `express-mongo-sanitize`, `compression`, `razorpay`, `axios`, `nodemailer`, `web-push`.
- **Frontend:** Vanilla HTML/CSS/JS SPA + SSR metadata injection (`frontend/index.html`, `frontend/app.js`, `frontend/styles.css`, `frontend/sw.js`, `frontend/manifest.webmanifest`) and isolated Admin Mobile PWA (`frontend/admin.html`, `frontend/admin.js`, `frontend/admin.css`, `frontend/admin-sw.js`, `frontend/admin-manifest.webmanifest`).
- **API Base Resolution (`frontend/app.js:6-15`, `frontend/admin.js:4-13`):** Uses relative same-origin `/api` in production (never calls `localhost` or legacy `onrender.com` / `flarelax.space` on production hosts).

---

## 3. Phase 1 — Domain, DNS, SSL & Hosting Audit

### Multi-Resolver DNS Results (Google `8.8.8.8`, Cloudflare `1.1.1.1`, Quad9 `9.9.9.9`)

| Domain | A Record (All 3 Resolvers) | CNAME / AAAA | TXT / MX | NS | TLS Status | Result |
|---|---|---|---|---|---|---|
| `theswambakery.in` | `ENOTFOUND` | `ENOTFOUND` | `ENOTFOUND` | `ENOTFOUND` | `ENOTFOUND` | **FAIL** |
| `www.theswambakery.in` | `ENOTFOUND` | `ENOTFOUND` | `ENOTFOUND` | `ENOTFOUND` | `ENOTFOUND` | **FAIL** |
| `theswamybakery.in` *(checked typo variant)* | `ENOTFOUND` | — | — | — | — | **FAIL** |
| `swamybakery.in` | `103.118.182.21` | `ENODATA` | `ENODATA` | `ns23/24.domaincontrol.com` | Valid TLS 1.3 (Let's Encrypt `YR2`, `Dec 6 2026` → `Mar 6 2027`) | **PASS** |
| `www.swamybakery.in` | `103.118.182.21` | `ENODATA` | `ENODATA` | `ENODATA` | Valid SAN (`api`, root, `www`) | **PASS** |
| `api.swamybakery.in` | `103.118.182.21` | `ENODATA` | `ENODATA` | `ENODATA` | Valid SAN (`api`, root, `www`) | **WARNING** *(serves HTML at `/` — fixed locally)* |
| `api-e-commerce.flarelax.space` | `103.118.182.21` | — | — | — | Active Flarelax host | **WARNING** *(needs `noindex` — fixed locally)* |
| `e-commerce-1-m0mc.onrender.com` | `216.24.57.18`, `216.24.57.16` | — | — | — | Legacy Render host still live | **WARNING** *(retire once signed off)* |

### Redirect & Endpoint Reachability Evidence

| Tested URL | Observed Hop Chain | Status | Latency | Result |
|---|---|---|---|---|
| `http://swamybakery.in/` | `301` → `https://swamybakery.in/` (`200`) | `200` | 153 ms + 409 ms | **PASS** |
| `https://swamybakery.in/` | Direct `200`, `canonical=https://swamybakery.in/` | `200` | 150 ms | **PASS** |
| `https://www.swamybakery.in/` | `301` → `https://swamybakery.in/` (`200`) | `200` | 67 ms + 66 ms | **PASS** |
| `http://www.swamybakery.in/` | `301` → `https://www.swamybakery.in/` → `301` → `https://swamybakery.in/` (`200`) | `200` | 155+177+83 ms | **PASS** *(0 loops)* |
| `https://api.swamybakery.in/api/health` | `200`, `{"status":"ok","db":"connected"}` | `200` | 125 ms | **PASS** |
| `https://api.swamybakery.in/` | `200` full storefront HTML (`30,860 B`), no `noindex` | `200` | 505 ms | **WARNING** *(fixed locally in `seo.js`)* |
| `https://swamybakery.in/admin/` | `200`, Admin Login Console | `200` | 43 ms | **PASS** |
| `https://swamybakery.in/robots.txt` | `200`, valid Disallow + Sitemap | `200` | 41 ms | **PASS** |
| `https://swamybakery.in/sitemap.xml` | `200`, 26 unique URLs | `200` | 82 ms | **PASS** |
| `https://swamybakery.in/feeds/google-merchant.xml` | `200`, 8 XML product items (`8,804 B`) | `200` | 74 ms | **PASS** |
| Multi-region external availability probes | No external global synthetic-monitoring tool available in local sandbox | — | — | **NOT VERIFIED** |

---

## 4. Phase 2 — Backend Route Inventory & Live API Audit

**89 Express routes** discovered across `backend/server.js` (7), `backend/services/seo.js` (6 dynamic + static/noindex SSR routes), and 13 route modules under `backend/routes/` (`coupons`, `categories`, `products`, `orders`, `users`, `shiprocket`, `payments`, `push`, `security`, `location`, `settings`, `adminMobile`, `media`).

### Live Production API Verification Table (`https://swamybakery.in`)

| Method | Endpoint | Auth | Expected | Observed Status & Time | Result | Evidence |
|---|---|---|---|---|---|---|
| `GET` | `/api/health` | Public | `200` ok + DB | `200` (41–178 ms) | **PASS** | `{"status":"ok","db":"connected"}` |
| `GET` | `/api/ready` | Public | `200` ready | `200` (40–128 ms) | **PASS** | `{"status":"ready","db":"connected"}` |
| `GET` | `/api/config` | Public | `200` public key | `200` (83 ms) | **PASS** | `razorpayMode: "live"`, public Key ID only (no secret) |
| `GET` | `/api/products` | Public (`optionalAuth` after local fix) | `200` active list | `200` (81 ms) | **PASS** | 8 active products returned, `Cache-Control: public, max-age=30` |
| `GET` | `/api/products/:id` | Public | `200` / `404` | Verified via SSR `/product/*` & tests | **PASS** | All 8 product pages `200 OK` |
| `GET` | `/api/categories` | Public | `200` categories | `200` (103 ms) | **PASS** | 3 categories (`mixture`, `Chips`, `Kumari Special`) |
| `GET` | `/api/coupons` | Public | `200` coupons | `200` (74 ms) | **PASS** | `SWAMY10` (`10%`, `min: 499`, `active: true`) |
| `POST` | `/api/coupons/validate` (₹498) | Public | `400` min order | `400` (77 ms) | **PASS** | `"Minimum order ₹499 required for SWAMY10"` |
| `POST` | `/api/coupons/validate` (₹499) | Public | `200` discount ₹50 | `200` (72 ms) | **PASS** | `{"success":true,"code":"SWAMY10","discount":50}` |
| `POST` | `/api/coupons/validate` (₹999) | Public | `200` discount ₹100 | `200` (70 ms) | **PASS** | `{"success":true,"code":"SWAMY10","discount":100}` |
| `POST` | `/api/coupons/validate` (`INVALIDCOUPON`) | Public | `404` invalid | `404` (71 ms) | **PASS** | `"Invalid or expired promo code"` |
| `GET` | `/api/settings` | Public | `200` settings | `200` (73 ms) | **PASS** | `freeDeliveryAbove: 999`, `deliveryCharge: 79` |
| `GET` | `/api/push/vapid-public-key` | Public | `200` VAPID key | `200` (43 ms) | **PASS** | Public key present |
| `GET` | `/api/shiprocket/serviceability?pincode=629802&weight=0.5` | Public | `200` couriers | `200` (353 ms) | **PASS** | `deliveryAvailable: true`, 3 couriers (`Shadowfax`, `Delhivery`, `Ekart`), `pickupPincode: "629802"` |
| `GET` | `/api/shiprocket/serviceability?pincode=123` | Public | `400` validation | `400` (43 ms) | **PASS** | `"Valid 6-digit pincode is required"` |
| `GET` | `/api/shiprocket/track/INVALID!AWB` | Public + `trackingLimiter` | `400` format check | `400` (42 ms) | **PASS** | `"Invalid AWB tracking number format"`, `ratelimit-limit: 30` |
| `POST` | `/api/shiprocket/webhook` | `x-api-key` | `401` invalid token | **`503`** (42 ms) | **FAIL** | `"Shiprocket webhook token not configured"` (`SHIPROCKET_WEBHOOK_TOKEN` unset in Flarelax) |
| `GET` | `/api/location/search?q=Neyyoor` | Public | `200` results | `200` (543 ms) | **PASS** | Returns Neyyoor `629802`/`629804` |
| `GET` | `/api/location/reverse?lat=8.2039&lng=77.3193` | Public | `200` address | `200` (970 ms) | **PASS** | Returns Eraniel/Thuckalay, Kanniyakumari |
| `POST` | `/api/payments/create-order` (empty/COD) | `optionalAuth` + `checkoutLimiter` | `400` rejected | `400` (43 ms) | **PASS** | `"Invalid order data"`, `ratelimit-limit: 30` |
| `POST` | `/api/orders` (COD) | `optionalAuth` + `checkoutLimiter` | `400` COD blocked | `400` (41 ms) | **PASS** | `"Cash on Delivery (COD) is not supported..."` |
| `POST` | `/api/payments/webhook` (no sig) | HMAC `x-razorpay-signature` | `400` No signature | `400` (41 ms) | **PASS** | `"No signature"` (proves `RAZORPAY_WEBHOOK_SECRET` is configured) |
| `GET` | `/api/orders/all`, `/my-orders`, `/api/users`, `/api/admin/dashboard-stats`, `/api/admin/config-health`, `/api/security/events`, `/api/payments/reconciliation/summary`, `/api/push/stats` | `auth` (+ `isAdmin`) | `401` no token | `401` (41–58 ms) | **PASS** | All 8 protected endpoints reject unauthenticated requests; `/api/admin/*` sends `Cache-Control: no-store, private` |
| `GET` | `/api/health` (`Origin: https://swamybakery.in`) | CORS | `200` allowed | `200` (41 ms) | **PASS** | `Access-Control-Allow-Origin: https://swamybakery.in` |
| `GET` | `/api/health` (`Origin: https://evil-untrusted-origin.example`) | CORS | `403` blocked | `403` (42 ms) | **PASS** | `{"success":false,"message":"Not allowed by CORS"}` |
| `POST` | `/api/users/register`, `/login`, `/forgot-password`, `/verify-reset-otp`, `/reset-password`, `/change-password` | Public / `auth` + limiters | Validated | Not mutated on prod; verified via hermetic suites | **NOT VERIFIED (live write)** / **PASS (automated)** | Preserved production user data & avoided real emails |

---

## 5. Phase 3 — Complete Customer Journey & Business Rules Verification

Verified via live browser automation on **`https://swamybakery.in/`** (zero payment clicks, zero form submissions):

- **Catalog & Product Variants (`PASS`):** All 8 active products loaded in `#shop` (`Thenkuzhal ₹75`, `Munthiri Kothu ₹150`, `Ripen Banana Chips ₹180`, `Banana Chips ₹150`, `Sweet Mixture ₹100`, `Gram Mixture ₹100`, `Bombay Mixture ₹100`, `Spicy Mixture ₹100`); all 3 categories (`mixture`, `Chips`, `Kumari Special`) filtered cleanly; `Banana Chips` PDP weight switches updated prices cleanly (`250g: ₹150`, `500g: ₹300`, `750g: ₹450`, `1kg: ₹600`) with FSSAI Registration No. `22418083000777` displayed.
- **Cart Persistence & Removal (`PASS`):** Added item persisted across `location.reload()`; `✕ Remove` emptied cart cleanly to `0`.
- **Exact Boundary Calculations (`PASS`):**
  - `₹450` (and API `₹498`): `SWAMY10` rejected (`400` min ₹499 required), Delivery = `₹79`.
  - `INVALID999`: Rejected (`404` invalid promo code).
  - `₹499` (API): `SWAMY10` accepted (`discount: ₹50`).
  - `₹600` (live Cart): `SWAMY10` `-₹60` (10%) + Delivery `₹79` = **₹619**.
  - `₹900` (live Cart): Delivery `₹79` (`Add ₹99 more to unlock FREE Delivery`) = **₹979**.
  - `₹1000` (live Cart): Delivery `FREE` = **₹1000**.
  - `₹1050` (live Cart): `SWAMY10` `-₹105` (10%) + Delivery `FREE` = **₹945** (proves coupon & free-delivery threshold operate independently).
- **Checkout (`PASS` UI / `BLOCKED` Live Payment):** Confirmed `Email Address (Optional)` (no `*`), `Phone *`, COD absent (Razorpay only), live pincode `629802` check (`Delivery available to 629802 via Shadowfax Surface · Est. 2 days`). End-to-end payment completion, order confirmation, and order tracking were verified in automated test harnesses (`optionalEmailCheckout.test.js`, `emailService.test.js`) and **not** executed as a real paid order on production (`NOT VERIFIED` live / `BLOCKED` by Razorpay risk whitelist).

---

## 6. Phase 4 — Razorpay Payment Audit

- **Production Credentials & Mode (`PASS`):** `GET https://swamybakery.in/api/config` returns `razorpayMode: "live"` and public Key ID `rzp_live_U8sbQjMcjqtSp3`. Key Secret and Webhook Secret are strictly server-side (`backend/services/razorpay.js`) and never exposed in frontend JS, `/api/config`, GitHub, or logs.
- **Order Creation, Signature Verification, Idempotency & Webhook (`PASS`):**
  - Server-side price recomputation (`calculateOrderTotals`), single-flight idempotency (`_inFlightCreateOrders` + `idempotencyKey`), timing-safe HMAC-SHA256 verification (`verifyPaymentSignature`, `verifyWebhookSignature` using dedicated `RAZORPAY_WEBHOOK_SECRET`), strict `INR` & paise amount verification, duplicate-order unique sparse indexes (`payment.razorpay_payment_id`, `payment.razorpay_order_id`), and background payment reconciliation (`backend/services/reconciliation.js`).
  - Live webhook probe confirmed `RAZORPAY_WEBHOOK_SECRET` is configured (`400 No signature`, not `503`).
- **Live Risk Engine Blocker (`BLOCKED` — Critical):** Prior live checkout attempt (`order_U8soTh440j6fsm`) failed inside `api.razorpay.com/v1/standard_checkout/payments/create/ajax` with `payment_risk_check_failed` (*"Payment blocked as website does not match registered website(s)"*). Requires Razorpay Support to sync/whitelist `https://swamybakery.in` (and confirm whether the trailing slash in `https://swamybakery.in/` caused the mismatch).

---

## 7. Phase 5 — Shiprocket Audit

- **Auth, Token Caching & Serviceability (`PASS`):** Live `GET /api/shiprocket/serviceability?pincode=629802&weight=0.5` succeeded (`200 OK`, `353 ms`, `pickupPincode: "629802"`, 3 couriers). `getSRToken()` caches bearer tokens for 23 h, deduplicates concurrent logins, and retries once on `401`.
- **Unpaid & Test-Mode Isolation (`PASS`):** `syncOrderToShiprocket()` strictly skips `pending`/`cancelled` orders, unpaid online orders, `payment.mode === 'test'` orders, and `NODE_ENV=test`.
- **Optional-Email Billing Fallback (`PASS`):** `buildShiprocketPayload()` falls back to `process.env.SHIPROCKET_EMAIL || 'swamybakery3@gmail.com'` whenever checkout email is omitted.
- **Pickup Location (`NOT VERIFIED` live admin check):** Code reads `SHIPROCKET_PICKUP_LOCATION` or queries Shiprocket's active primary pickup address (`/settings/company/pickup`); actual Shiprocket warehouse address string was not queried via admin token during this read-only audit.
- **Webhook Processing (`FAIL` — High):** Live `POST https://swamybakery.in/api/shiprocket/webhook` returns **`503`** because `SHIPROCKET_WEBHOOK_TOKEN` is missing in Flarelax env vars.
- **Duplicate Shipment Concurrency (`PASS` after local fix):** Added `_inFlightShiprocketSync` single-flight lock in `backend/services/shiprocket.js` (verified by `productionAuditFixes.test.js`: 3 concurrent sync calls coalesce into 1).

---

## 8. Phase 6 — Email & OTP Audit

- **Provider Architecture (`PASS`):** Flarelax blocks outbound SMTP ports `587` and `465` (`ECONNREFUSED`). `backend/services/emailService.js` uses **Brevo HTTPS API (`POST https://api.brevo.com/v3/smtp/email` over port 443)** as primary provider when `BREVO_API_KEY` is configured, with automatic Nodemailer SMTP fallback for local/VPS hosts.
- **OTP & Order Email Security (`PASS`):** 6-digit OTPs are SHA-256 hashed (`${email}:${otp}`), expire in 5 minutes, enforce 60-second resend cooldown, cap attempts, are single-use via atomic MongoDB claim, redact secrets/emails/OTPs from logs, and never leak account existence (`GENERIC_FORGOT_MSG`). Order emails are deduplicated via atomic `Order.notifiedStatuses` markers (`email:confirmed`, `email:shipped`, `email:out_for_delivery`, `email:delivered`, `email:cancelled`), sent only after verified payment, and cleanly skipped when optional checkout email is blank.
- **Domain Email Authentication — SPF / DKIM / DMARC (`WARNING` — Medium):** `swamybakery.in` currently has **no `TXT` or `MX` records** (`ENODATA` across all 3 DNS resolvers) because Brevo sends from freemail `swamybakery3@gmail.com`. Authenticating `swamybakery.in` as a custom sender domain in Brevo and publishing Brevo's DKIM + SPF + DMARC DNS records at GoDaddy is strongly recommended to maximize inbox placement.

---

## 9. Phase 7 — Security Audit

- **Dependency Vulnerabilities (`PASS`):** `npm audit --omit=dev` in `backend/` reported **0 vulnerabilities** across 154 production dependencies.
- **Headers & CORS (`PASS`):** Live responses include strict `Content-Security-Policy`, `Strict-Transport-Security: max-age=31536000; includeSubDomains`, `X-Frame-Options: SAMEORIGIN`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, and exact-origin CORS rejecting untrusted origins with `403`.
- **RBAC, IDOR, Rate Limiting & Injection Protection (`PASS`):** `express-mongo-sanitize`, strict route rate limiters (`200/15m` global, `20/15m` auth, `30/15m` checkout & tracking, `15/15m` password reset), timing-safe HMAC/token comparisons, server-side pricing recomputation, atomic stock deduction (`stock: { $gte: qty }`), image magic-byte/MIME/2 MB checks, and admin RBAC verified both in code and live (`401`).
- **Two Security Gaps Discovered & Fixed Locally:**
  1. `optionalAuth` (`backend/middleware/auth.js`) now enforces `tokenVersion` (`tv`) revocation against MongoDB (previously skipped).
  2. `GET /api/products?includeInactive=true` (`backend/routes/products.js`) is now restricted to authenticated `admin` tokens only.

---

## 10. Phase 8 — Complete SEO Audit

- **Technical SEO (`PASS` on `swamybakery.in` / `WARNING` on API subdomain):**
  - `robots.txt` (`200 OK`): cleanly disallows `/admin`, `/api/`, `/cart`, `/checkout`, `/account`, `/myorders`, `/wishlist`, `/order-success` and declares `Sitemap: https://swamybakery.in/sitemap.xml`.
  - `sitemap.xml` (`200 OK`): **26 unique URLs** (`0` duplicates); **26 / 26 returned `200 OK`**, exact self-referencing canonicals, **exact `1` `<h1>` per page**, `0` duplicate titles, `0` missing `alt` attributes, `0` invalid JSON-LD scripts, `0` fake `AggregateRating` entries.
  - Private SPA routes (`/cart`, `/checkout`) return `X-Robots-Tag: noindex, nofollow` and `Cache-Control: no-store`.
  - **Fixed locally:** `api.swamybakery.in` non-`/api/*` paths now `301` redirect to `https://swamybakery.in` with `X-Robots-Tag: noindex, nofollow`, and `*.flarelax.space` / `*.onrender.com` responses now include `X-Robots-Tag: noindex, nofollow`.
- **Structured Data & Merchant Feed (`PASS`):** `Bakery+LocalBusiness+Organization`, `WebSite`, `BreadcrumbList`, `CollectionPage`, `Article` (6 original Kanyakumari snack guides), and `Product` schemas match live 250 g prices (`INR`, `InStock`, `Swamy Bakery`). `/feeds/google-merchant.xml` serves all 8 items with exact 250 g prices, `79.00 INR` shipping, and `200 OK` product images.
- **Content & Local SEO (`PASS` / minor casing fix):** Consistent NAP (`Swamy Bakery`, `Monday Market, Neyyoor, Kanniyakumari, Tamil Nadu 629802`, `+91-9080729355`, `swamybakery3@gmail.com`). Lowercase `/category/mixture` SSR heading/title title-cased locally (`Mixture`). Note: `openingHoursSpecification` is not yet configured in LocalBusiness JSON-LD (only add verified business hours once confirmed).
- **Google Integrations (`NOT VERIFIED` — Manual Account Setup):** Technical feeds/sitemaps are ready, but Google Search Console verification tag, Google Analytics 4 (`gtag.js`), Google Business Profile, and Google Merchant Center account link are not installed/verified.

---

## 11. Phases 9 & 10 — Performance, Responsiveness & UX Audit

- **Live Server Latency & Transfer Metrics (`PASS`):**
  - Homepage TTFB: `150–204 ms` (`18.9 KB` gzipped HTML).
  - SSR product/category/guide TTFB: `54–155 ms` (all gzip-compressed).
  - Core API latency: `40–128 ms` (`GET /api/products` 81 ms, `GET /api/health` 41 ms, `POST /api/coupons/validate` 70–77 ms).
  - Asset sizes: `app.js?v=18` (`215 KB` raw), `styles.css?v=13` (`105 KB` raw), `hero-snacks.webp` (`109 KB`), `hero-snacks-mobile.webp` (`50 KB`), `logo.webp` (`11 KB`), 6 product images (`49–50 KB`), `thenkuzhal` (`133 KB` JPEG), `munthiri-kothu` (`181 KB` JPEG).
  - **Caching Fix Applied Locally (`backend/server.js`):** Versioned `?v=` `.js`/`.css` assets previously returned `Cache-Control: public, max-age=0`; updated to `public, max-age=31536000, immutable` (and `max-age=604800` for root logos) while preserving `no-cache, no-store` on `/sw.js` and `max-age=0` on HTML.
- **Core Web Vitals / Lighthouse (`NOT VERIFIED`):** External Lighthouse/PageSpeed Insights scores (FCP, LCP, INP, CLS) were not executed from an external Google PSI runner in this environment.
- **Mobile Responsiveness & UX (`PASS`):** Verified live at `375×812`, `390×844`, `768×1024`, `1366×768`, and `1920×1080` — **0 horizontal overflow**, **0 broken images**, **0 console errors**, working smart PWA Install App banner, dismiss-to-delivery-bar toggle, search, modals, and PWA manifest (`Swamy Bakery` / `Swamy`, `standalone`, `192×192` & `512×512`).

---

## 12. Phase 11 — Admin Panel Audit

- **Logged-Out Security Gate (`PASS`):** Verified live at `https://swamybakery.in/admin/` (`200 OK`, `0` console errors): renders isolated Admin Login card while hiding sidebar, topbar, and data tables; all `/api/admin/*`, `/api/orders/all`, `/api/users`, `/api/security/events`, `/api/payments/reconciliation/*`, and `/api/push/stats` endpoints return `401` without a valid admin JWT and `/api/admin/*` sends `Cache-Control: no-store, private`.
- **Authenticated Live Admin Operations (`NOT VERIFIED` on prod):** Live authenticated CRUD (creating/editing/deleting products, categories, coupons, uploading images, updating orders/settings) was intentionally not run against production to avoid modifying genuine data; RBAC, session expiry preservation, image ref-guard, and optional-email order/customer display are verified via code inspection and automated suites.

---

## 13. Phases 12 & 13 — Database Integrity & Production Deployment Configuration

- **MongoDB Atlas (`PASS`):** 13 Mongoose schemas inspected with proper unique sparse indexes (`Order.orderId`, `Order.idempotencyKey`, `payment.razorpay_payment_id`, `payment.razorpay_order_id`, `User.email`, `Product.slug`, `Category.slug`, `Coupon.code`, `MediaAsset.filename`), connection pooling (`maxPoolSize: 25`, `minPoolSize: 2`), atomic stock deduction (`stock: { $gte: qty }`), atomic order cancellation (`stockRestored: { $ne: true }`), and atomic coupon `maxUses` guard (added locally).
- **Backup & Recovery Recommendation:** Maintain automated daily MongoDB Atlas continuous backups/snapshots + periodic `backend/scripts/backup-snapshot.js` off-cluster EJSON exports before any schema/data change (pre-hygiene EJSON snapshot already archived).
- **Flarelax Deployment (`PASS` / `WARNING`):** Serving live commit `b4f260d`, Node 22 runtime, `MONGO_URI`, `JWT_SECRET`, `RAZORPAY_MODE=live`, live Razorpay keys + webhook secret, `BREVO_API_KEY`, `EMAIL_FROM`, `SHIPROCKET_EMAIL`/`PASSWORD`, `BAKERY_PINCODE=629802`, and `VAPID_*` confirmed working via live behavioral probes (zero secrets inspected or printed). Missing: **`SHIPROCKET_WEBHOOK_TOKEN`**.

### Production Environment Variable Checklist (Values Intentionally Omitted)

| Variable | Required? | Live Status | Notes |
|---|---|---|---|
| `NODE_ENV=production` | Yes | Confirmed | Active |
| `MONGO_URI` | Yes | Confirmed | `/api/ready` → `db: "connected"` |
| `JWT_SECRET` | Yes | Confirmed | Auth & RBAC active |
| `ALLOWED_ORIGINS` | Yes | Confirmed | Allows `swamybakery.in`; rejects untrusted (`403`) |
| `RAZORPAY_MODE=live` | Yes | Confirmed | `/api/config` → `"live"` |
| `RAZORPAY_LIVE_KEY_ID` / `RAZORPAY_KEY_ID` | Yes | Confirmed | `rzp_live_U8sbQjMcjqtSp3` |
| `RAZORPAY_LIVE_KEY_SECRET` / `RAZORPAY_KEY_SECRET` | Yes | Confirmed | Order creation active |
| `RAZORPAY_LIVE_WEBHOOK_SECRET` / `RAZORPAY_WEBHOOK_SECRET` | Yes | Confirmed | `/api/payments/webhook` → `400 No signature` |
| `SHIPROCKET_EMAIL` & `SHIPROCKET_PASSWORD` | Yes | Confirmed | Live serviceability returns 3 couriers |
| `SHIPROCKET_PICKUP_LOCATION` | Recommended | `NOT VERIFIED` | Set explicitly to match Shiprocket primary pickup name |
| `SHIPROCKET_WEBHOOK_TOKEN` | **Yes** | **MISSING (`503`)** | Must be set in Flarelax + Shiprocket Webhook `x-api-key` |
| `BAKERY_PINCODE=629802` | Yes | Confirmed | Returned as `pickupPincode: "629802"` |
| `BREVO_API_KEY` & `EMAIL_FROM` | Yes | Confirmed | Brevo HTTPS API active over port 443 |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | Yes | Confirmed | `/api/push/vapid-public-key` returns key |
| `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` | Optional | `NOT VERIFIED` | Falls back to MongoDB `MediaAsset` (`/api/media/*`) if unset |

---

## 14. Bugs Discovered & Local Fixes Implemented (Phase 14)

| # | Severity | Root Cause | Affected File & Line | Impact | Status / Fix | Verification Test |
|---|---|---|---|---|---|---|
| 1 | **Critical** | Razorpay live risk engine blocks `https://swamybakery.in` (`payment_risk_check_failed`) | External (Razorpay Dashboard/Risk Engine) | Production | `BLOCKED` — Raise Razorpay Support ticket with `rzp_live_U8sbQjMcjqtSp3` & `order_U8soTh440j6fsm` | Re-test live ₹1–₹229 checkout once Razorpay confirms |
| 2 | **High** | `theswambakery.in` / `www.theswambakery.in` not configured in DNS (`ENOTFOUND`) | External (Domain Registrar / DNS) | Production | `FAIL` — Clarify intended primary domain; current live domain is `swamybakery.in` | DNS A/CNAME resolution across 8.8.8.8 / 1.1.1.1 |
| 3 | **High** | `SHIPROCKET_WEBHOOK_TOKEN` unset in Flarelax → `503` on webhook | Production Env (`backend/routes/shiprocket.js:190`) | Production | `FAIL` — Add secret in Flarelax & Shiprocket Webhook settings | `POST /api/shiprocket/webhook` returns `401` (bad token) / `200` (valid) |
| 4 | **Medium** | `optionalAuth` skipped `tokenVersion` (`tv`) revocation check | `backend/middleware/auth.js:39-49` | Production & Local | **FIXED LOCALLY** — Made `optionalAuth` async and enforced `User.tokenVersion` match | `productionAuditFixes.test.js` (`PASS`) |
| 5 | **Medium** | `api.swamybakery.in/` & PaaS hosts served duplicate indexable storefront HTML | `backend/services/seo.js:542-554` | Production | **FIXED LOCALLY** — `301` redirect non-`/api/*` on `api.swamybakery.in` + `X-Robots-Tag: noindex, nofollow` on API/PaaS hosts | `productionAuditFixes.test.js` (`PASS`) |
| 6 | **Medium** | `syncOrderToShiprocket` lacked in-flight single-flight lock for concurrent calls | `backend/services/shiprocket.js:184-210` | Production & Local | **FIXED LOCALLY** — Added `_inFlightShiprocketSync` coalescing Map by `orderId` | `productionAuditFixes.test.js` (`PASS`) |
| 7 | **Medium** | No SPF/DKIM/DMARC records on `swamybakery.in` (Brevo sends via Gmail freemail) | External (GoDaddy DNS + Brevo) | Production | `WARNING` — Authenticate `swamybakery.in` in Brevo + add DNS TXT records | `dig TXT swamybakery.in` + Brevo Domain Verified |
| 8 | **Low** | `GET /api/products?includeInactive=true` honored for unauthenticated callers | `backend/routes/products.js:122-150` | Production & Local | **FIXED LOCALLY** — Added `optionalAuth`; restricted `includeInactive=true` to `admin` role | `productionAuditFixes.test.js` (`PASS`) |
| 9 | **Low** | Versioned `?v=` CSS/JS served with `Cache-Control: public, max-age=0` | `backend/server.js:282-292` | Production | **FIXED LOCALLY** — Set `public, max-age=31536000, immutable` for `?v=` JS/CSS and `max-age=604800` for logos | `productionAuditFixes.test.js` (`PASS`) |
| 10 | **Low** | Category `/category/mixture` rendered lowercase `mixture` in `<title>` & `<h1>` | `backend/services/seo.js:889-899` | Production | **FIXED LOCALLY** — Title-cased all-lowercase category display names on SSR category pages | `productionAuditFixes.test.js` (`PASS`) |
| 11 | **Low** | Coupon `uses` increment lacked `$expr: { $lt: ['$uses', '$maxUses'] }` guard | `backend/services/orderFinalizer.js:359-364` | Production & Local | **FIXED LOCALLY** — Added atomic `$lt: ['$uses', '$maxUses']` condition | Verified via syntax + `optionalEmailCheckout.test.js` (`PASS`) |

---

## 15. Automated Test Results

| Test Suite | Command / Isolation | Passed | Failed | Skipped | Status |
|---|---|---:|---:|---:|---|
| `productionAuditFixes.test.js` | `MONGO_URI=mongodb://127.0.0.1:1/disabled` (hermetic) | 6 | 0 | 0 | **PASS** |
| `pwaInstallBanner.test.js` | Hermetic VM + manifest/PNG checks | 7 | 0 | 0 | **PASS** |
| `optionalEmailCheckout.test.js` | Hermetic in-memory Mongoose + VM | 6 | 0 | 0 | **PASS** |
| `emailService.test.js` | Loopback mock SMTP + Brevo mock | 17 | 0 | 0 | **PASS** |
| `app.test.js` (10 non-DB suites) | `MONGO_URI=mongodb://127.0.0.1:1/disabled` | 38 | 0 | 5 *(DB-only)* | **PASS** |
| DB-dependent suites (`checkoutTimeout`, `imageStorage`, `launchReadiness`, 2 `app.test.js` DB suites) | Intentionally isolated from production MongoDB Atlas | — | — | 29 *(DB-only)* | **NOT VERIFIED** *(requires separate non-prod test MongoDB URI)* |
| **Total Executed** | | **74** | **0** | **5** | **PASS (0 failures)** |

---

## 16. Remaining Manual Tasks & Production Deployment Checklist

1. **Resolve Razorpay Live Risk Whitelist (`CRITICAL / BLOCKED`):** Contact Razorpay Help & Support referencing verified website `https://swamybakery.in`, Live Key ID `rzp_live_U8sbQjMcjqtSp3`, and blocked order `order_U8soTh440j6fsm` (`payment_risk_check_failed`). Confirm live checkout completes end-to-end once cleared.
2. **Clarify Domain Naming (`HIGH / FAIL`):** Confirm whether `https://swamybakery.in` is the final domain (recommended — already live, SSL-issued, Razorpay-verified, and indexed in sitemap/GMC) or whether you intended to register and point `theswambakery.in`.
3. **Configure `SHIPROCKET_WEBHOOK_TOKEN` (`HIGH / FAIL`):** Generate a strong random token, add `SHIPROCKET_WEBHOOK_TOKEN` in Flarelax environment variables, and set the same value as `x-api-key` for `https://swamybakery.in/api/shiprocket/webhook` in the Shiprocket dashboard.
4. **Approve & Deploy Local Hardening Fixes:** Review and approve committing/pushing the 6 local backend fixes + `productionAuditFixes.test.js` to `origin/main` so Flarelax deploys them.
5. **Authenticate `swamybakery.in` in Brevo (`MEDIUM`):** Add Brevo DKIM, SPF, and DMARC TXT records in GoDaddy DNS and switch `EMAIL_FROM` to an `@swamybakery.in` address (e.g., `Swamy Bakery <orders@swamybakery.in>`).
6. **Connect Google Accounts (`MEDIUM`):** Verify `https://swamybakery.in` in Google Search Console (submit `/sitemap.xml`), submit `/feeds/google-merchant.xml` in Google Merchant Center, add GA4 Measurement ID if analytics tracking is desired, and verify Google Business Profile.
7. **Retire Legacy Render Deployment (`LOW`):** Suspend `e-commerce-1-m0mc.onrender.com` after confirming live Flarelax payments and webhooks succeed.
8. **Run External Lighthouse / PageSpeed Insights & Real-Device PWA Check (`LOW`):** Run PageSpeed Insights on `https://swamybakery.in/` and test PWA installation on physical Android Chrome and iOS Safari.
