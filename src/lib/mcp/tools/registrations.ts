import "server-only";

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Prisma } from "@/generated/prisma/client";
import { getMcpDb } from "@/lib/mcp/db";
import {
  SCHEMA_CAVEATS,
  clampLimit,
  clampOffset,
  formatIstDateTime,
  getIstBucket,
  jsonToolResult,
  parseIstRange,
  salesDate,
  toInr,
  validOrderWhere,
} from "@/lib/mcp/helpers";
import {
  customerKey,
  maskEmail,
  maskLocation,
  maskMobile,
  maskName,
} from "@/lib/mcp/mask";

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const val =
    sorted.length % 2 === 0
      ? (sorted[mid - 1] + sorted[mid]) / 2
      : sorted[mid];
  return Number(val.toFixed(2));
}

function pct(part: number, total: number): number {
  if (total === 0) return 0;
  return Number(((part / total) * 100).toFixed(2));
}

export function registerRegistrationTools(server: McpServer) {
  // 1) registrations_summary
  server.registerTool(
    "registrations_summary",
    {
      description: `Summarise customer registrations in IST (Asia/Kolkata): total signups, % mobile verified, % marketingOptIn, % who placed at least one valid order, and median days from signup to first valid order, grouped by day, week, or month. ${SCHEMA_CAVEATS}`,
      inputSchema: {
        from: z
          .string()
          .optional()
          .describe("Start date in IST (YYYY-MM-DD or ISO). Defaults to 30 days ago."),
        to: z
          .string()
          .optional()
          .describe("End date in IST (YYYY-MM-DD or ISO). Defaults to now."),
        group_by: z
          .enum(["day", "week", "month"])
          .optional()
          .default("day")
          .describe("Time bucket granularity in IST: day, week, or month."),
      },
    },
    async ({ from, to, group_by }) => {
      const { fromDate, toDate, fromIst, toIst } = parseIstRange(from, to);
      const db = getMcpDb();

      const users = await db.user.findMany({
        where: {
          role: "CUSTOMER",
          createdAt: { gte: fromDate, lte: toDate },
        },
        select: {
          id: true,
          createdAt: true,
          mobileVerifiedAt: true,
          marketingOptIn: true,
          orders: {
            where: validOrderWhere(),
            select: { placedAt: true, createdAt: true },
          },
        },
        orderBy: { createdAt: "asc" },
      });

      const buckets = new Map<
        string,
        {
          signups: number;
          mobileVerified: number;
          optedIn: number;
          ordered: number;
          daysToFirstOrder: number[];
        }
      >();

      const allDaysToFirstOrder: number[] = [];
      let totalVerified = 0;
      let totalOptedIn = 0;
      let totalOrdered = 0;

      for (const u of users) {
        const key = getIstBucket(u.createdAt, group_by);
        const bucket = buckets.get(key) ?? {
          signups: 0,
          mobileVerified: 0,
          optedIn: 0,
          ordered: 0,
          daysToFirstOrder: [],
        };

        bucket.signups += 1;
        if (u.mobileVerifiedAt) {
          bucket.mobileVerified += 1;
          totalVerified += 1;
        }
        if (u.marketingOptIn) {
          bucket.optedIn += 1;
          totalOptedIn += 1;
        }

        if (u.orders.length > 0) {
          bucket.ordered += 1;
          totalOrdered += 1;
          const firstOrderTime = Math.min(
            ...u.orders.map((o) => salesDate(o).getTime()),
          );
          const days = Math.max(
            0,
            (firstOrderTime - u.createdAt.getTime()) / (1000 * 60 * 60 * 24),
          );
          bucket.daysToFirstOrder.push(days);
          allDaysToFirstOrder.push(days);
        }

        buckets.set(key, bucket);
      }

      const series = Array.from(buckets.entries()).map(([period, b]) => ({
        period,
        signups: b.signups,
        mobileVerifiedPct: pct(b.mobileVerified, b.signups),
        marketingOptInPct: pct(b.optedIn, b.signups),
        orderedPct: pct(b.ordered, b.signups),
        medianDaysToFirstOrder: median(b.daysToFirstOrder),
      }));

      return jsonToolResult({
        range: { from: fromIst, to: toIst, timezone: "Asia/Kolkata" },
        groupBy: group_by,
        totals: {
          signups: users.length,
          mobileVerifiedPct: pct(totalVerified, users.length),
          marketingOptInPct: pct(totalOptedIn, users.length),
          orderedPct: pct(totalOrdered, users.length),
          medianDaysToFirstOrder: median(allDaysToFirstOrder),
        },
        series,
      });
    },
  );

  // 2) list_registrations
  server.registerTool(
    "list_registrations",
    {
      description: `List registered customers (masked PII) with signup date, last login, marketing opt-in, latest address city/state/pincodePrefix, valid order count, total spent (INR), and last order date. Max 100 rows per call. ${SCHEMA_CAVEATS}`,
      inputSchema: {
        from: z.string().optional().describe("Signup start date in IST (YYYY-MM-DD or ISO). Defaults to 30 days ago."),
        to: z.string().optional().describe("Signup end date in IST (YYYY-MM-DD or ISO). Defaults to now."),
        has_ordered: z.boolean().optional().describe("Filter by whether the customer has at least one valid order."),
        opted_in: z.boolean().optional().describe("Filter by marketingOptIn status."),
        limit: z.number().int().min(1).max(100).optional().describe("Max rows (1-100, default 50)."),
        offset: z.number().int().min(0).optional().describe("Pagination offset (default 0)."),
      },
    },
    async ({ from, to, has_ordered, opted_in, limit, offset }) => {
      const { fromDate, toDate, fromIst, toIst } = parseIstRange(from, to);
      const take = clampLimit(limit, 50);
      const skip = clampOffset(offset);
      const db = getMcpDb();

      const where: Prisma.UserWhereInput = {
        role: "CUSTOMER",
        createdAt: { gte: fromDate, lte: toDate },
        ...(opted_in !== undefined ? { marketingOptIn: opted_in } : {}),
        ...(has_ordered === true
          ? { orders: { some: validOrderWhere() } }
          : has_ordered === false
            ? { orders: { none: validOrderWhere() } }
            : {}),
      };

      const [totalCount, users] = await Promise.all([
        db.user.count({ where }),
        db.user.findMany({
          where,
          orderBy: { createdAt: "desc" },
          take,
          skip,
          select: {
            id: true,
            name: true,
            mobile: true,
            email: true,
            marketingOptIn: true,
            createdAt: true,
            lastLoginAt: true,
            addresses: {
              where: { deletedAt: null },
              orderBy: { createdAt: "desc" },
              take: 1,
              select: { city: true, state: true, pincode: true },
            },
            orders: {
              where: validOrderWhere(),
              select: { totalPaise: true, placedAt: true, createdAt: true },
            },
          },
        }),
      ]);

      const rows = users.map((u) => {
        const addr = u.addresses[0];
        const totalPaise = u.orders.reduce((s, o) => s + o.totalPaise, 0);
        const lastOrderDate =
          u.orders.length > 0
            ? new Date(Math.max(...u.orders.map((o) => salesDate(o).getTime())))
            : null;

        return {
          customerKey: customerKey(u.id),
          name: maskName(u.name),
          mobile: maskMobile(u.mobile),
          email: maskEmail(u.email),
          signupDate: formatIstDateTime(u.createdAt),
          lastLoginAt: u.lastLoginAt ? formatIstDateTime(u.lastLoginAt) : null,
          optedIn: u.marketingOptIn,
          location: addr
            ? maskLocation(addr.city, addr.state, addr.pincode)
            : null,
          validOrders: u.orders.length,
          totalSpentInr: toInr(totalPaise),
          lastOrderDate: lastOrderDate ? formatIstDateTime(lastOrderDate) : null,
        };
      });

      return jsonToolResult({
        range: { from: fromIst, to: toIst, timezone: "Asia/Kolkata" },
        pagination: { total: totalCount, limit: take, offset: skip },
        customers: rows,
      });
    },
  );

  // 3) registered_never_ordered
  server.registerTool(
    "registered_never_ordered",
    {
      description: `List registered customers (masked PII) who have never placed a valid order, including their active cart item count & value (INR), wishlist count, and last login. Max 100 rows per call. ${SCHEMA_CAVEATS}`,
      inputSchema: {
        from: z.string().optional().describe("Signup start date in IST (YYYY-MM-DD or ISO). Defaults to 30 days ago."),
        to: z.string().optional().describe("Signup end date in IST (YYYY-MM-DD or ISO). Defaults to now."),
        opted_in: z.boolean().optional().describe("Filter by marketingOptIn status."),
        limit: z.number().int().min(1).max(100).optional().describe("Max rows (1-100, default 50)."),
        offset: z.number().int().min(0).optional().describe("Pagination offset (default 0)."),
      },
    },
    async ({ from, to, opted_in, limit, offset }) => {
      const { fromDate, toDate, fromIst, toIst } = parseIstRange(from, to);
      const take = clampLimit(limit, 50);
      const skip = clampOffset(offset);
      const now = new Date();
      const db = getMcpDb();

      const where: Prisma.UserWhereInput = {
        role: "CUSTOMER",
        createdAt: { gte: fromDate, lte: toDate },
        ...(opted_in !== undefined ? { marketingOptIn: opted_in } : {}),
        orders: { none: validOrderWhere() },
      };

      const [totalCount, users] = await Promise.all([
        db.user.count({ where }),
        db.user.findMany({
          where,
          orderBy: { createdAt: "desc" },
          take,
          skip,
          select: {
            id: true,
            name: true,
            mobile: true,
            email: true,
            marketingOptIn: true,
            createdAt: true,
            lastLoginAt: true,
            addresses: {
              where: { deletedAt: null },
              orderBy: { createdAt: "desc" },
              take: 1,
              select: { city: true, state: true, pincode: true },
            },
            carts: {
              where: { expiresAt: { gt: now } },
              orderBy: { updatedAt: "desc" },
              take: 1,
              select: {
                items: {
                  select: {
                    quantity: true,
                    comboOfferId: true,
                    comboOffer: { select: { comboPricePaise: true, isActive: true } },
                    variant: { select: { pricePaise: true } },
                  },
                },
              },
            },
            _count: { select: { wishlist: true } },
          },
        }),
      ]);

      const rows = users.map((u) => {
        const addr = u.addresses[0];
        const activeCart = u.carts[0];
        let cartItemCount = 0;
        let cartValuePaise = 0;

        if (activeCart) {
          const countedCombos = new Set<string>();
          for (const item of activeCart.items) {
            cartItemCount += item.quantity;
            if (item.comboOfferId && item.comboOffer?.isActive) {
              if (!countedCombos.has(item.comboOfferId)) {
                countedCombos.add(item.comboOfferId);
                cartValuePaise += item.comboOffer.comboPricePaise;
              }
            } else {
              cartValuePaise += item.variant.pricePaise * item.quantity;
            }
          }
        }

        return {
          customerKey: customerKey(u.id),
          name: maskName(u.name),
          mobile: maskMobile(u.mobile),
          email: maskEmail(u.email),
          signupDate: formatIstDateTime(u.createdAt),
          lastLoginAt: u.lastLoginAt ? formatIstDateTime(u.lastLoginAt) : null,
          optedIn: u.marketingOptIn,
          location: addr
            ? maskLocation(addr.city, addr.state, addr.pincode)
            : null,
          activeCartItemCount: cartItemCount,
          activeCartValueInr: toInr(cartValuePaise),
          wishlistCount: u._count.wishlist,
        };
      });

      return jsonToolResult({
        range: { from: fromIst, to: toIst, timezone: "Asia/Kolkata" },
        pagination: { total: totalCount, limit: take, offset: skip },
        customers: rows,
      });
    },
  );

  // 12) customer_cohorts
  server.registerTool(
    "customer_cohorts",
    {
      description: `Monthly signup cohort analysis in IST: per signup month, returns signups, % ordered within 7/30/90 days, % repeat buyers (2+ valid orders), total cohort revenue (INR), and revenue per signup (INR). ${SCHEMA_CAVEATS}`,
      inputSchema: {
        from: z
          .string()
          .optional()
          .describe("Cohort signup start date in IST (YYYY-MM-DD or ISO). Defaults to 30 days ago (pass e.g. 6 months ago for multi-month cohorts)."),
        to: z.string().optional().describe("Cohort signup end date in IST (YYYY-MM-DD or ISO). Defaults to now."),
      },
    },
    async ({ from, to }) => {
      const { fromDate, toDate, fromIst, toIst } = parseIstRange(from, to);
      const db = getMcpDb();

      const users = await db.user.findMany({
        where: {
          role: "CUSTOMER",
          createdAt: { gte: fromDate, lte: toDate },
        },
        select: {
          id: true,
          createdAt: true,
          orders: {
            where: validOrderWhere(),
            select: { totalPaise: true, placedAt: true, createdAt: true },
          },
        },
        orderBy: { createdAt: "asc" },
      });

      const cohorts = new Map<
        string,
        {
          signups: number;
          ordered7d: number;
          ordered30d: number;
          ordered90d: number;
          repeatBuyers: number;
          revenuePaise: number;
        }
      >();

      const DAY_MS = 24 * 60 * 60 * 1000;

      for (const u of users) {
        const month = getIstBucket(u.createdAt, "month");
        const entry = cohorts.get(month) ?? {
          signups: 0,
          ordered7d: 0,
          ordered30d: 0,
          ordered90d: 0,
          repeatBuyers: 0,
          revenuePaise: 0,
        };

        entry.signups += 1;

        if (u.orders.length > 0) {
          const orderTimes = u.orders.map((o) => salesDate(o).getTime());
          const firstOrderMs = Math.min(...orderTimes);
          const daysToFirst = (firstOrderMs - u.createdAt.getTime()) / DAY_MS;

          if (daysToFirst <= 7) entry.ordered7d += 1;
          if (daysToFirst <= 30) entry.ordered30d += 1;
          if (daysToFirst <= 90) entry.ordered90d += 1;
          if (u.orders.length >= 2) entry.repeatBuyers += 1;

          for (const o of u.orders) {
            entry.revenuePaise += o.totalPaise;
          }
        }

        cohorts.set(month, entry);
      }

      const rows = Array.from(cohorts.entries()).map(([signupMonth, c]) => ({
        signupMonth,
        signups: c.signups,
        orderedWithin7dPct: pct(c.ordered7d, c.signups),
        orderedWithin30dPct: pct(c.ordered30d, c.signups),
        orderedWithin90dPct: pct(c.ordered90d, c.signups),
        repeatBuyersPct: pct(c.repeatBuyers, c.signups),
        totalRevenueInr: toInr(c.revenuePaise),
        revenuePerSignupInr: toInr(
          c.signups > 0 ? Math.round(c.revenuePaise / c.signups) : 0,
        ),
      }));

      return jsonToolResult({
        range: { from: fromIst, to: toIst, timezone: "Asia/Kolkata" },
        cohorts: rows,
      });
    },
  );
}
