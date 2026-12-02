# Read-Only Marketing & Analytics MCP Server

This application exposes a **stateless, read-only Model Context Protocol (MCP)** server over Streamable HTTP so Claude can analyse registrations, orders, products, wishlists, and abandoned carts without exposing raw customer PII or write access.

---

## 1. Connector URL & Environment Variables

### Environment Variables
Add these two variables to your deployment environment (`.env` / hosting dashboard):

```env
# Random 32+ character secret used for MCP endpoint auth and customerKey hashing
MCP_SECRET="<generate-a-long-random-secret>"

# Read-only Supabase pooler connection string for the mcp_readonly role
DATABASE_URL_READONLY="postgresql://mcp_readonly.<project-ref>:<STRONG_PASSWORD>@aws-0-ap-south-1.pooler.supabase.com:5432/postgres"
```

> **Supavisor Pooler Username Format:**  
> On Supabase's `ap-south-1` pooler, the username **must** include your project reference: `mcp_readonly.<project-ref>` (for example, `mcp_readonly.abcdefghijklmnop`). You can copy the `<project-ref>` from your existing `DATABASE_URL` (`postgres.<project-ref>`).

### Claude Connector URL
```
https://aasthasilverandjewels.in/api/mcp/<MCP_SECRET>
```

Authentication accepts **either**:
- The `<MCP_SECRET>` path segment in `/api/mcp/[token]`, **or**
- `Authorization: Bearer <MCP_SECRET>` header.

The endpoint enforces `crypto.timingSafeEqual`, a **60 requests/minute per IP** rate limit, and returns `405 Method Not Allowed` for `GET`/`DELETE` (stateless `POST`-only mode).

---

## 2. Supabase Read-Only Role Setup (SQL)

Run the following SQL in the **Supabase SQL Editor** (replace `<STRONG_PASSWORD>` with a strong password):

```sql
-- 1. Create dedicated read-only role with strict transaction & timeout guards
CREATE ROLE mcp_readonly WITH LOGIN PASSWORD '<STRONG_PASSWORD>';
ALTER ROLE mcp_readonly SET default_transaction_read_only = on;
ALTER ROLE mcp_readonly SET statement_timeout = '15s';

-- 2. Allow schema usage
GRANT USAGE ON SCHEMA public TO mcp_readonly;

-- 3. Grant SELECT only on analytics-safe tables
GRANT SELECT ON TABLE
  public.users,
  public.addresses,
  public.orders,
  public.order_items,
  public.products,
  public.product_variants,
  public.categories,
  public.carts,
  public.cart_items,
  public.wishlist_items
TO mcp_readonly;

-- 4. Grant column-level SELECT on payments EXCLUDING rawPayload
GRANT SELECT (
  id,
  "orderId",
  provider,
  status,
  "amountPaise",
  currency,
  "refundedPaise",
  "providerOrderId",
  "providerPaymentId",
  "providerSignature",
  method,
  "failureCode",
  "failureDescription",
  "capturedAt",
  "createdAt",
  "updatedAt"
) ON public.payments TO mcp_readonly;

-- Explicitly NO access to:
-- otp_requests, sessions, rate_limits, audit_logs, webhook_events, notifications
```

### Row-Level Security (RLS) Check
Check whether RLS is enabled on any of those tables:

```sql
SELECT schemaname, tablename, rowsecurity
FROM pg_tables
WHERE schemaname = 'public'
  AND tablename IN (
    'users', 'addresses', 'orders', 'order_items', 'payments',
    'products', 'product_variants', 'categories',
    'carts', 'cart_items', 'wishlist_items'
  )
ORDER BY tablename;
```

- If `rowsecurity` is `false` on all of them (the default for Prisma-managed tables on Supabase), no RLS policies are needed.
- If `rowsecurity` is `true` on any table, add an explicit read-only `SELECT` policy for `mcp_readonly` on each RLS-enabled table (this is safer than `BYPASSRLS`, because it keeps RLS intact and scopes access strictly to `SELECT`):

```sql
-- Example: run only for tables where rowsecurity = true
CREATE POLICY "mcp_readonly_select" ON public.users FOR SELECT TO mcp_readonly USING (true);
CREATE POLICY "mcp_readonly_select" ON public.addresses FOR SELECT TO mcp_readonly USING (true);
CREATE POLICY "mcp_readonly_select" ON public.orders FOR SELECT TO mcp_readonly USING (true);
CREATE POLICY "mcp_readonly_select" ON public.order_items FOR SELECT TO mcp_readonly USING (true);
CREATE POLICY "mcp_readonly_select" ON public.payments FOR SELECT TO mcp_readonly USING (true);
CREATE POLICY "mcp_readonly_select" ON public.products FOR SELECT TO mcp_readonly USING (true);
CREATE POLICY "mcp_readonly_select" ON public.product_variants FOR SELECT TO mcp_readonly USING (true);
CREATE POLICY "mcp_readonly_select" ON public.categories FOR SELECT TO mcp_readonly USING (true);
CREATE POLICY "mcp_readonly_select" ON public.carts FOR SELECT TO mcp_readonly USING (true);
CREATE POLICY "mcp_readonly_select" ON public.cart_items FOR SELECT TO mcp_readonly USING (true);
CREATE POLICY "mcp_readonly_select" ON public.wishlist_items FOR SELECT TO mcp_readonly USING (true);
```

---

## 3. Data Rules & Privacy Masking

- **Currency:** All monetary amounts are converted from paise to **INR rupees** (2 decimal places).
- **Timezone:** All date inputs and outputs use **IST (`Asia/Kolkata`)**. Default range is the **last 30 days**. Sales date uses `placedAt`, falling back to `createdAt`.
- **Valid Orders:** `status IN ('CONFIRMED', 'PACKED', 'SHIPPED', 'DELIVERED')` AND `paymentStatus IN ('PAID', 'AUTHORIZED', 'PARTIALLY_REFUNDED')`. `PENDING`, `CANCELLED`, `RETURN_REQUESTED`, `RETURNED`, and `REFUNDED` orders are reported separately and never included in revenue.
- **PII Masking:** Every tool masks customer data:
  - `customerKey`: first 12 hex characters of `sha256(userId + MCP_SECRET)`
  - `name`: first name + last initial (e.g. `Priya S.`)
  - `mobile`: country code + masked middle + last 4 digits (e.g. `91******3210`)
  - `email`: first character + `***@` + domain (e.g. `p***@gmail.com`)
  - `location`: `city`, `state`, and first 3 digits of `pincode` only
  - Never returned: raw `userId`, `shipName`, `shipMobile`, `shipEmail`, `shipLine1`, `shipLine2`, full `pincode`, `trackingNumber`, payment/provider IDs, `rawPayload`, `internalNote`, `customerNote`, OTPs, or tokens.
- **Known Schema Caveats:**
  - No `deliveredAt` column exists (`DELIVERED` time ≈ `updatedAt`).
  - `Product.viewCount` is not populated in the database (views are tracked client-side in GA4/Meta Pixel).
  - No UTM / signup source data is stored yet.

---

## 4. Available Tools (15)

| # | Tool | Description |
|---|------|-------------|
| 1 | `registrations_summary` | Signups, % mobile verified, % `marketingOptIn`, % placed a valid order, median days signup → first order (`day` \| `week` \| `month`). |
| 2 | `list_registrations` | Masked customer list with signup date, last login, `optedIn`, latest address location, valid orders, total spent (INR), last order date. |
| 3 | `registered_never_ordered` | Masked customers with 0 valid orders + active cart item count & value (INR), wishlist count, last login. |
| 4 | `sales_summary` | Revenue, valid orders, AOV, units, discounts, Partial COD vs Prepaid split, Express count, new vs returning split, and excluded non-revenue order counts/values. |
| 5 | `list_orders` | Orders with `orderNumber`, IST date, `customerKey`, masked location, line items, totals, payment type, express flag, statuses. |
| 6 | `checkout_dropoffs` | Orders stuck in `PENDING` or `FAILED`: count, value, top products, and how many customers later placed a valid order. |
| 7 | `sales_by_product` | Per-product units sold, revenue, order count, avg selling price, avg discount vs MRP (%), ranked by revenue. |
| 8 | `list_products` | Catalog list with canonical product URL, category, MRP, selling price, discount %, available stock (`stockQuantity - reservedQuantity`), `salesCount`, ratings, created date. |
| 9 | `repeat_customers` | Masked repeat buyers (`min_orders`, default 2) with order count, total spent, first/last order dates, avg days between orders, `optedIn`. |
| 10 | `abandoned_carts` | Carts with items idle longer than `idle_hours` (default 2) with no subsequent valid order: logged-in (masked) + guest summary counts. |
| 11 | `wishlist_top` | Most-wishlisted products, wishlist count, and how many wishlisters bought the product. |
| 12 | `customer_cohorts` | Monthly signup cohorts: signups, % ordered within 7/30/90 days, % repeat buyers, revenue per signup (INR). |
| 13 | `coupon_performance` | Per-coupon orders, revenue, discount given, AOV, and new vs returning split. |
| 14 | `city_breakdown` | Valid orders, revenue, AOV, and Partial COD share % by `shipCity` and `shipState`. |
| 15 | `tracking_health` | Valid orders vs orders with `metaCapiSentAt` set, % sent to Meta CAPI, and up to 50 `orderNumber`s missing it. |
