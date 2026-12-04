# Swamy Bakery — Backup, Recovery & Incident Response Plan

## 1. MongoDB Atlas Automated Backups
- **Provider**: MongoDB Atlas Cloud Backup (M0/M2/M5/Dedicated snapshots).
- **Retention**: Enable daily automated snapshots with minimum 7–30 day retention and Point-in-Time Recovery (PITR) on dedicated tiers.
- **Logical Export (Manual / Cron)**:
  ```bash
  mongodump --uri="$MONGO_URI" --archive=swamybakery-$(date +%F).gz --gzip
  ```
- **Restoration**:
  ```bash
  mongorestore --uri="$MONGO_URI" --archive=swamybakery-YYYY-MM-DD.gz --gzip --nsInclude="swamybakery.*"
  ```

## 2. Payment Reconciliation (Razorpay ↔ MongoDB)
1. If a customer reports a debited payment whose order remained `pending`:
   - Look up the `razorpay_order_id` in Razorpay Dashboard → **Orders / Payments**.
   - Confirm payment status is `captured` and `amount` matches `Order.total * 100`.
   - Re-trigger the `payment.captured` webhook from Razorpay Dashboard, or verify via `POST /api/orders`.
2. **Idempotency**: `Order.stockDeducted` and `Order.idempotencyKey` guarantee that replaying webhooks never double-deducts stock or duplicates orders.

## 3. Shiprocket Recovery
- If Shiprocket was unreachable during checkout, the order remains safely `confirmed` in MongoDB with `shiprocketSyncStatus: "failed"` and `shiprocketError`.
- Recover from `/admin` → **Orders** → **Retry Failed Shiprocket** (calls `POST /api/shiprocket/retry-failed`).

## 4. Inventory Consistency Audit
- Compare `Product.stock` against recent confirmed orders and cancelled orders (cancellations automatically restore `Product.stock`).
- Use `/admin` → **Products** to adjust stock counts if manual reconciliation is needed.
