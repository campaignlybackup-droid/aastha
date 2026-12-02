import "server-only";

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Prisma } from "@/generated/prisma/client";
import type { OrderStatus } from "@/generated/prisma/enums";
import { getMcpDb } from "@/lib/mcp/db";
import {
  EXCLUDED_NON_REVENUE_STATUSES,
  SCHEMA_CAVEATS,
  clampLimit,
  clampOffset,
  derivePaymentType,
  formatIstDateTime,
  getIstBucket,
  isExpressDelivery,
  jsonToolResult,
  parseIstRange,
  salesDate,
  salesDateRangeWhere,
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

const ORDER_STATUS_VALUES = [
  "PENDING",
  "CONFIRMED",
  "CANCELLED",
  "PACKED",
  "SHIPPED",
  "DELIVERED",
  "RETURN_REQUESTED",
  "RETURNED",
  "REFUNDED",
] as const;

export function registerOrderTools(server: McpServer) {
  // 4) sales_summary
  server.registerTool(
    "sales_summary",
    {
      description: `Revenue and order analytics in IST (Asia/Kolkata): valid order revenue (INR), order count, AOV, units sold, discount total, partial COD vs prepaid split, express delivery count, new vs returning customer orders & revenue, and separate non-revenue counts/values (PENDING, CANCELLED, RETURN_REQUESTED, RETURNED, REFUNDED). ${SCHEMA_CAVEATS}`,
      inputSchema: {
        from: z.string().optional().describe("Start date in IST (YYYY-MM-DD or ISO). Defaults to 30 days ago."),
        to: z.string().optional().describe("End date in IST (YYYY-MM-DD or ISO). Defaults to now."),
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

      const [validOrders, nonRevenueOrders] = await Promise.all([
        db.order.findMany({
          where: {
            AND: [validOrderWhere(), salesDateRangeWhere(fromDate, toDate)],
          },
          select: {
            id: true,
            userId: true,
            totalPaise: true,
            discountPaise: true,
            shippingPaise: true,
            paymentStatus: true,
            internalNote: true,
            placedAt: true,
            createdAt: true,
            items: { select: { quantity: true } },
          },
          orderBy: { createdAt: "asc" },
        }),
        db.order.groupBy({
          by: ["status"],
          where: {
            status: { in: EXCLUDED_NON_REVENUE_STATUSES },
            createdAt: { gte: fromDate, lte: toDate },
          },
          _count: { _all: true },
          _sum: { totalPaise: true },
        }),
      ]);

      // Determine each user's first-ever valid order to classify new vs returning
      const userIds = Array.from(new Set(validOrders.map((o) => o.userId)));
      const firstValidOrderByUser = new Map<string, string>();
      if (userIds.length > 0) {
        const allUserValidOrders = await db.order.findMany({
          where: {
            userId: { in: userIds },
            ...validOrderWhere(),
          },
          select: { id: true, userId: true, placedAt: true, createdAt: true },
        });
        const earliest = new Map<string, { id: string; ts: number }>();
        for (const o of allUserValidOrders) {
          const ts = salesDate(o).getTime();
          const prev = earliest.get(o.userId);
          if (!prev || ts < prev.ts) {
            earliest.set(o.userId, { id: o.id, ts });
          }
        }
        for (const [uid, val] of earliest.entries()) {
          firstValidOrderByUser.set(uid, val.id);
        }
      }

      const buckets = new Map<
        string,
        {
          revenuePaise: number;
          orders: number;
          units: number;
          discountPaise: number;
          partialCodOrders: number;
          partialCodRevenuePaise: number;
          prepaidOrders: number;
          prepaidRevenuePaise: number;
          expressOrders: number;
          newCustomerOrders: number;
          newCustomerRevenuePaise: number;
          returningCustomerOrders: number;
          returningCustomerRevenuePaise: number;
        }
      >();

      let totalRevenuePaise = 0;
      let totalUnits = 0;
      let totalDiscountPaise = 0;
      let partialCodOrders = 0;
      let partialCodRevenuePaise = 0;
      let prepaidOrders = 0;
      let prepaidRevenuePaise = 0;
      let expressOrders = 0;
      let newCustomerOrders = 0;
      let newCustomerRevenuePaise = 0;
      let returningCustomerOrders = 0;
      let returningCustomerRevenuePaise = 0;

      for (const o of validOrders) {
        const dt = salesDate(o);
        const key = getIstBucket(dt, group_by);
        const b = buckets.get(key) ?? {
          revenuePaise: 0,
          orders: 0,
          units: 0,
          discountPaise: 0,
          partialCodOrders: 0,
          partialCodRevenuePaise: 0,
          prepaidOrders: 0,
          prepaidRevenuePaise: 0,
          expressOrders: 0,
          newCustomerOrders: 0,
          newCustomerRevenuePaise: 0,
          returningCustomerOrders: 0,
          returningCustomerRevenuePaise: 0,
        };

        const units = o.items.reduce((s, i) => s + i.quantity, 0);
        const payType = derivePaymentType(o.internalNote, o.paymentStatus);
        const express = isExpressDelivery(o.internalNote, o.shippingPaise);
        const isNew = firstValidOrderByUser.get(o.userId) === o.id;

        b.revenuePaise += o.totalPaise;
        b.orders += 1;
        b.units += units;
        b.discountPaise += o.discountPaise;

        totalRevenuePaise += o.totalPaise;
        totalUnits += units;
        totalDiscountPaise += o.discountPaise;

        if (payType === "partial_cod") {
          b.partialCodOrders += 1;
          b.partialCodRevenuePaise += o.totalPaise;
          partialCodOrders += 1;
          partialCodRevenuePaise += o.totalPaise;
        } else {
          b.prepaidOrders += 1;
          b.prepaidRevenuePaise += o.totalPaise;
          prepaidOrders += 1;
          prepaidRevenuePaise += o.totalPaise;
        }

        if (express) {
          b.expressOrders += 1;
          expressOrders += 1;
        }

        if (isNew) {
          b.newCustomerOrders += 1;
          b.newCustomerRevenuePaise += o.totalPaise;
          newCustomerOrders += 1;
          newCustomerRevenuePaise += o.totalPaise;
        } else {
          b.returningCustomerOrders += 1;
          b.returningCustomerRevenuePaise += o.totalPaise;
          returningCustomerOrders += 1;
          returningCustomerRevenuePaise += o.totalPaise;
        }

        buckets.set(key, b);
      }

      const series = Array.from(buckets.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([period, b]) => ({
          period,
          revenueInr: toInr(b.revenuePaise),
          validOrders: b.orders,
          aovInr: b.orders > 0 ? toInr(Math.round(b.revenuePaise / b.orders)) : 0,
          units: b.units,
          discountInr: toInr(b.discountPaise),
          partialCodOrders: b.partialCodOrders,
          partialCodRevenueInr: toInr(b.partialCodRevenuePaise),
          prepaidOrders: b.prepaidOrders,
          prepaidRevenueInr: toInr(b.prepaidRevenuePaise),
          expressOrders: b.expressOrders,
          newCustomerOrders: b.newCustomerOrders,
          newCustomerRevenueInr: toInr(b.newCustomerRevenuePaise),
          returningCustomerOrders: b.returningCustomerOrders,
          returningCustomerRevenueInr: toInr(b.returningCustomerRevenuePaise),
        }));

      const nonRevenueBreakdown: Record<
        string,
        { count: number; valueInr: number }
      > = {};
      for (const s of EXCLUDED_NON_REVENUE_STATUSES) {
        nonRevenueBreakdown[s] = { count: 0, valueInr: 0 };
      }
      for (const row of nonRevenueOrders) {
        nonRevenueBreakdown[row.status] = {
          count: row._count._all,
          valueInr: toInr(row._sum.totalPaise ?? 0),
        };
      }

      const validCount = validOrders.length;

      return jsonToolResult({
        range: { from: fromIst, to: toIst, timezone: "Asia/Kolkata" },
        groupBy: group_by,
        totals: {
          revenueInr: toInr(totalRevenuePaise),
          validOrders: validCount,
          aovInr: validCount > 0 ? toInr(Math.round(totalRevenuePaise / validCount)) : 0,
          units: totalUnits,
          discountInr: toInr(totalDiscountPaise),
          paymentSplit: {
            partialCod: {
              orders: partialCodOrders,
              revenueInr: toInr(partialCodRevenuePaise),
            },
            prepaid: {
              orders: prepaidOrders,
              revenueInr: toInr(prepaidRevenuePaise),
            },
          },
          expressOrders,
          customerSplit: {
            new: {
              orders: newCustomerOrders,
              revenueInr: toInr(newCustomerRevenuePaise),
            },
            returning: {
              orders: returningCustomerOrders,
              revenueInr: toInr(returningCustomerRevenuePaise),
            },
          },
        },
        excludedNonRevenueOrders: nonRevenueBreakdown,
        series,
      });
    },
  );

  // 5) list_orders
  server.registerTool(
    "list_orders",
    {
      description: `List orders in IST (Asia/Kolkata) with masked customerKey, city/state/pincodePrefix, line items (INR), couponCode, payment type, express flag, and statuses. Defaults to valid orders unless a specific status is requested. Max 100 rows per call. ${SCHEMA_CAVEATS}`,
      inputSchema: {
        from: z.string().optional().describe("Start date in IST (YYYY-MM-DD or ISO). Defaults to 30 days ago."),
        to: z.string().optional().describe("End date in IST (YYYY-MM-DD or ISO). Defaults to now."),
        status: z
          .enum(ORDER_STATUS_VALUES)
          .optional()
          .describe("Optional OrderStatus filter. When omitted, returns valid paid/confirmed orders only."),
        limit: z.number().int().min(1).max(100).optional().describe("Max rows (1-100, default 50)."),
        offset: z.number().int().min(0).optional().describe("Pagination offset (default 0)."),
      },
    },
    async ({ from, to, status, limit, offset }) => {
      const { fromDate, toDate, fromIst, toIst } = parseIstRange(from, to);
      const take = clampLimit(limit, 50);
      const skip = clampOffset(offset);
      const db = getMcpDb();

      const where: Prisma.OrderWhereInput = status
        ? {
            status: status as OrderStatus,
            ...(status === "PENDING" || status === "CANCELLED"
              ? { createdAt: { gte: fromDate, lte: toDate } }
              : salesDateRangeWhere(fromDate, toDate)),
          }
        : {
            AND: [validOrderWhere(), salesDateRangeWhere(fromDate, toDate)],
          };

      const [totalCount, orders] = await Promise.all([
        db.order.count({ where }),
        db.order.findMany({
          where,
          orderBy: { createdAt: "desc" },
          take,
          skip,
          select: {
            orderNumber: true,
            userId: true,
            status: true,
            paymentStatus: true,
            subtotalPaise: true,
            discountPaise: true,
            shippingPaise: true,
            totalPaise: true,
            couponCode: true,
            shipCity: true,
            shipState: true,
            shipPincode: true,
            internalNote: true,
            placedAt: true,
            createdAt: true,
            items: {
              select: {
                productName: true,
                variantTitle: true,
                quantity: true,
                unitPricePaise: true,
                unitMrpPaise: true,
              },
            },
          },
        }),
      ]);

      const rows = orders.map((o) => ({
        orderNumber: o.orderNumber,
        date: formatIstDateTime(salesDate(o)),
        customerKey: customerKey(o.userId),
        location: maskLocation(o.shipCity, o.shipState, o.shipPincode),
        items: o.items.map((i) => ({
          name: i.productName,
          variant: i.variantTitle,
          qty: i.quantity,
          unitPriceInr: toInr(i.unitPricePaise),
          mrpInr: toInr(i.unitMrpPaise),
        })),
        subtotalInr: toInr(o.subtotalPaise),
        discountInr: toInr(o.discountPaise),
        couponCode: o.couponCode,
        shippingInr: toInr(o.shippingPaise),
        totalInr: toInr(o.totalPaise),
        paymentType: derivePaymentType(o.internalNote, o.paymentStatus),
        express: isExpressDelivery(o.internalNote, o.shippingPaise),
        status: o.status,
        paymentStatus: o.paymentStatus,
      }));

      return jsonToolResult({
        range: { from: fromIst, to: toIst, timezone: "Asia/Kolkata" },
        pagination: { total: totalCount, limit: take, offset: skip },
        orders: rows,
      });
    },
  );

  // 6) checkout_dropoffs
  server.registerTool(
    "checkout_dropoffs",
    {
      description: `Analyse checkout drop-offs (orders stuck in PENDING or paymentStatus FAILED): total count, value (INR), top products in dropped orders, and how many of those customers later placed a valid order. ${SCHEMA_CAVEATS}`,
      inputSchema: {
        from: z.string().optional().describe("Start date in IST (YYYY-MM-DD or ISO). Defaults to 30 days ago."),
        to: z.string().optional().describe("End date in IST (YYYY-MM-DD or ISO). Defaults to now."),
      },
    },
    async ({ from, to }) => {
      const { fromDate, toDate, fromIst, toIst } = parseIstRange(from, to);
      const db = getMcpDb();

      const dropoffs = await db.order.findMany({
        where: {
          createdAt: { gte: fromDate, lte: toDate },
          OR: [{ status: "PENDING" }, { paymentStatus: "FAILED" }],
        },
        select: {
          id: true,
          userId: true,
          totalPaise: true,
          createdAt: true,
          items: {
            select: {
              productId: true,
              productName: true,
              quantity: true,
              lineTotalPaise: true,
            },
          },
        },
      });

      const dropoffUserEarliest = new Map<string, Date>();
      const productAgg = new Map<
        string,
        { productName: string; dropoffCount: number; units: number; valuePaise: number }
      >();
      let totalValuePaise = 0;

      for (const d of dropoffs) {
        totalValuePaise += d.totalPaise;
        const prev = dropoffUserEarliest.get(d.userId);
        if (!prev || d.createdAt < prev) {
          dropoffUserEarliest.set(d.userId, d.createdAt);
        }

        const seenInOrder = new Set<string>();
        for (const item of d.items) {
          const pid = item.productId ?? `deleted:${item.productName}`;
          const entry = productAgg.get(pid) ?? {
            productName: item.productName,
            dropoffCount: 0,
            units: 0,
            valuePaise: 0,
          };
          if (!seenInOrder.has(pid)) {
            seenInOrder.add(pid);
            entry.dropoffCount += 1;
          }
          entry.units += item.quantity;
          entry.valuePaise += item.lineTotalPaise;
          productAgg.set(pid, entry);
        }
      }

      // Check how many of those customers later placed a valid order
      const dropoffUserIds = Array.from(dropoffUserEarliest.keys());
      let recoveredCustomerCount = 0;

      if (dropoffUserIds.length > 0) {
        const laterValidOrders = await db.order.findMany({
          where: {
            userId: { in: dropoffUserIds },
            ...validOrderWhere(),
          },
          select: { userId: true, placedAt: true, createdAt: true },
        });

        const recoveredSet = new Set<string>();
        for (const vo of laterValidOrders) {
          const dropDate = dropoffUserEarliest.get(vo.userId);
          if (dropDate && salesDate(vo).getTime() > dropDate.getTime()) {
            recoveredSet.add(vo.userId);
          }
        }
        recoveredCustomerCount = recoveredSet.size;
      }

      const topProducts = Array.from(productAgg.values())
        .sort((a, b) => b.units - a.units)
        .slice(0, 20)
        .map((p) => ({
          productName: p.productName,
          droppedOrders: p.dropoffCount,
          units: p.units,
          valueInr: toInr(p.valuePaise),
        }));

      return jsonToolResult({
        range: { from: fromIst, to: toIst, timezone: "Asia/Kolkata" },
        dropoffOrders: dropoffs.length,
        uniqueDropoffCustomers: dropoffUserIds.length,
        customersWhoLaterOrdered: recoveredCustomerCount,
        recoveryRatePct:
          dropoffUserIds.length > 0
            ? Number(((recoveredCustomerCount / dropoffUserIds.length) * 100).toFixed(2))
            : 0,
        dropoffValueInr: toInr(totalValuePaise),
        topProducts,
      });
    },
  );

  // 9) repeat_customers
  server.registerTool(
    "repeat_customers",
    {
      description: `List repeat buyers (masked PII) with at least min_orders valid orders: order count, total spent (INR), first/last order dates, average days between orders, and marketing opt-in status. Max 100 rows per call. ${SCHEMA_CAVEATS}`,
      inputSchema: {
        min_orders: z.number().int().min(2).optional().default(2).describe("Minimum valid orders (default 2)."),
        from: z.string().optional().describe("Optional start date in IST for filtering orders (YYYY-MM-DD or ISO)."),
        to: z.string().optional().describe("Optional end date in IST for filtering orders (YYYY-MM-DD or ISO)."),
        limit: z.number().int().min(1).max(100).optional().describe("Max rows (1-100, default 50)."),
        offset: z.number().int().min(0).optional().describe("Pagination offset (default 0)."),
      },
    },
    async ({ min_orders, from, to, limit, offset }) => {
      const take = clampLimit(limit, 50);
      const skip = clampOffset(offset);
      const db = getMcpDb();

      const hasDateFilter = Boolean(from || to);
      const range = hasDateFilter ? parseIstRange(from, to) : null;

      const orderFilter: Prisma.OrderWhereInput = range
        ? { AND: [validOrderWhere(), salesDateRangeWhere(range.fromDate, range.toDate)] }
        : validOrderWhere();

      const users = await db.user.findMany({
        where: {
          role: "CUSTOMER",
          orders: { some: orderFilter },
        },
        select: {
          id: true,
          name: true,
          mobile: true,
          email: true,
          marketingOptIn: true,
          orders: {
            where: orderFilter,
            select: { totalPaise: true, placedAt: true, createdAt: true },
          },
        },
      });

      const qualifying = users
        .filter((u) => u.orders.length >= min_orders)
        .map((u) => {
          const sortedDates = u.orders
            .map((o) => salesDate(o))
            .sort((a, b) => a.getTime() - b.getTime());
          const firstOrder = sortedDates[0];
          const lastOrder = sortedDates[sortedDates.length - 1];
          const totalPaise = u.orders.reduce((s, o) => s + o.totalPaise, 0);

          let avgDaysBetweenOrders: number | null = null;
          if (sortedDates.length >= 2) {
            const totalSpanDays =
              (lastOrder.getTime() - firstOrder.getTime()) / (1000 * 60 * 60 * 24);
            avgDaysBetweenOrders = Number(
              (totalSpanDays / (sortedDates.length - 1)).toFixed(2),
            );
          }

          return {
            customerKey: customerKey(u.id),
            name: maskName(u.name),
            mobile: maskMobile(u.mobile),
            email: maskEmail(u.email),
            orderCount: u.orders.length,
            totalSpentInr: toInr(totalPaise),
            firstOrderDate: formatIstDateTime(firstOrder),
            lastOrderDate: formatIstDateTime(lastOrder),
            avgDaysBetweenOrders,
            optedIn: u.marketingOptIn,
            _sortSpend: totalPaise,
          };
        })
        .sort((a, b) => b._sortSpend - a._sortSpend);

      const page = qualifying.slice(skip, skip + take).map((row) => {
        const { _sortSpend, ...rest } = row;
        void _sortSpend;
        return rest;
      });

      return jsonToolResult({
        range: range
          ? { from: range.fromIst, to: range.toIst, timezone: "Asia/Kolkata" }
          : "all_time",
        minOrders: min_orders,
        pagination: { total: qualifying.length, limit: take, offset: skip },
        customers: page,
      });
    },
  );

  // 13) coupon_performance
  server.registerTool(
    "coupon_performance",
    {
      description: `Coupon performance on valid orders in IST: per couponCode, returns valid orders, revenue (INR), discount given (INR), AOV (INR), and new vs returning customer order split. ${SCHEMA_CAVEATS}`,
      inputSchema: {
        from: z.string().optional().describe("Start date in IST (YYYY-MM-DD or ISO). Defaults to 30 days ago."),
        to: z.string().optional().describe("End date in IST (YYYY-MM-DD or ISO). Defaults to now."),
      },
    },
    async ({ from, to }) => {
      const { fromDate, toDate, fromIst, toIst } = parseIstRange(from, to);
      const db = getMcpDb();

      const orders = await db.order.findMany({
        where: {
          AND: [
            validOrderWhere(),
            salesDateRangeWhere(fromDate, toDate),
            { couponCode: { not: null } },
          ],
        },
        select: {
          id: true,
          userId: true,
          couponCode: true,
          totalPaise: true,
          discountPaise: true,
          placedAt: true,
          createdAt: true,
        },
      });

      const userIds = Array.from(new Set(orders.map((o) => o.userId)));
      const firstValidOrderByUser = new Map<string, string>();
      if (userIds.length > 0) {
        const allUserValidOrders = await db.order.findMany({
          where: { userId: { in: userIds }, ...validOrderWhere() },
          select: { id: true, userId: true, placedAt: true, createdAt: true },
        });
        const earliest = new Map<string, { id: string; ts: number }>();
        for (const o of allUserValidOrders) {
          const ts = salesDate(o).getTime();
          const prev = earliest.get(o.userId);
          if (!prev || ts < prev.ts) earliest.set(o.userId, { id: o.id, ts });
        }
        for (const [uid, val] of earliest.entries()) {
          firstValidOrderByUser.set(uid, val.id);
        }
      }

      const byCoupon = new Map<
        string,
        {
          orders: number;
          revenuePaise: number;
          discountPaise: number;
          newOrders: number;
          returningOrders: number;
        }
      >();

      for (const o of orders) {
        const code = o.couponCode!;
        const entry = byCoupon.get(code) ?? {
          orders: 0,
          revenuePaise: 0,
          discountPaise: 0,
          newOrders: 0,
          returningOrders: 0,
        };
        entry.orders += 1;
        entry.revenuePaise += o.totalPaise;
        entry.discountPaise += o.discountPaise;
        if (firstValidOrderByUser.get(o.userId) === o.id) {
          entry.newOrders += 1;
        } else {
          entry.returningOrders += 1;
        }
        byCoupon.set(code, entry);
      }

      const coupons = Array.from(byCoupon.entries())
        .sort(([, a], [, b]) => b.revenuePaise - a.revenuePaise)
        .map(([couponCode, c]) => ({
          couponCode,
          orders: c.orders,
          revenueInr: toInr(c.revenuePaise),
          discountGivenInr: toInr(c.discountPaise),
          aovInr: c.orders > 0 ? toInr(Math.round(c.revenuePaise / c.orders)) : 0,
          newCustomerOrders: c.newOrders,
          returningCustomerOrders: c.returningOrders,
        }));

      return jsonToolResult({
        range: { from: fromIst, to: toIst, timezone: "Asia/Kolkata" },
        coupons,
      });
    },
  );

  // 14) city_breakdown
  server.registerTool(
    "city_breakdown",
    {
      description: `Geographic breakdown of valid orders by shipCity and shipState in IST: valid orders, revenue (INR), AOV (INR), and partial COD share %, ranked by revenue. Max 100 rows. ${SCHEMA_CAVEATS}`,
      inputSchema: {
        from: z.string().optional().describe("Start date in IST (YYYY-MM-DD or ISO). Defaults to 30 days ago."),
        to: z.string().optional().describe("End date in IST (YYYY-MM-DD or ISO). Defaults to now."),
        limit: z.number().int().min(1).max(100).optional().describe("Max rows (1-100, default 50)."),
      },
    },
    async ({ from, to, limit }) => {
      const { fromDate, toDate, fromIst, toIst } = parseIstRange(from, to);
      const take = clampLimit(limit, 50);
      const db = getMcpDb();

      const orders = await db.order.findMany({
        where: {
          AND: [validOrderWhere(), salesDateRangeWhere(fromDate, toDate)],
        },
        select: {
          shipCity: true,
          shipState: true,
          totalPaise: true,
          paymentStatus: true,
          internalNote: true,
        },
      });

      const agg = new Map<
        string,
        {
          city: string;
          state: string;
          orders: number;
          revenuePaise: number;
          partialCodOrders: number;
        }
      >();

      for (const o of orders) {
        const city = o.shipCity.trim();
        const state = o.shipState.trim();
        const key = `${city.toLowerCase()}::${state.toLowerCase()}`;
        const entry = agg.get(key) ?? {
          city,
          state,
          orders: 0,
          revenuePaise: 0,
          partialCodOrders: 0,
        };
        entry.orders += 1;
        entry.revenuePaise += o.totalPaise;
        if (derivePaymentType(o.internalNote, o.paymentStatus) === "partial_cod") {
          entry.partialCodOrders += 1;
        }
        agg.set(key, entry);
      }

      const cities = Array.from(agg.values())
        .sort((a, b) => b.revenuePaise - a.revenuePaise)
        .slice(0, take)
        .map((c) => ({
          city: c.city,
          state: c.state,
          validOrders: c.orders,
          revenueInr: toInr(c.revenuePaise),
          aovInr: c.orders > 0 ? toInr(Math.round(c.revenuePaise / c.orders)) : 0,
          partialCodSharePct: Number(
            ((c.partialCodOrders / c.orders) * 100).toFixed(2),
          ),
        }));

      return jsonToolResult({
        range: { from: fromIst, to: toIst, timezone: "Asia/Kolkata" },
        cities,
      });
    },
  );
}
