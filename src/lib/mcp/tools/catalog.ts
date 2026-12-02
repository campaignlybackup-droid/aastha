import "server-only";

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Prisma } from "@/generated/prisma/client";
import type { ProductStatus } from "@/generated/prisma/enums";
import { getMcpDb } from "@/lib/mcp/db";
import {
  SCHEMA_CAVEATS,
  clampLimit,
  clampOffset,
  formatIstDateTime,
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
  maskMobile,
  maskName,
} from "@/lib/mcp/mask";

const PRODUCT_STATUS_VALUES = ["DRAFT", "ACTIVE", "ARCHIVED"] as const;

export function registerCatalogTools(server: McpServer) {
  // 7) sales_by_product
  server.registerTool(
    "sales_by_product",
    {
      description: `Product sales performance on valid orders in IST: units sold, revenue (INR), order count, average selling price (INR), and average discount vs MRP (%), ranked by revenue. Max 100 rows. ${SCHEMA_CAVEATS}`,
      inputSchema: {
        from: z.string().optional().describe("Start date in IST (YYYY-MM-DD or ISO). Defaults to 30 days ago."),
        to: z.string().optional().describe("End date in IST (YYYY-MM-DD or ISO). Defaults to now."),
        category: z.string().optional().describe("Optional category slug or name filter."),
        limit: z.number().int().min(1).max(100).optional().describe("Max rows (1-100, default 50)."),
      },
    },
    async ({ from, to, category, limit }) => {
      const { fromDate, toDate, fromIst, toIst } = parseIstRange(from, to);
      const take = clampLimit(limit, 50);
      const db = getMcpDb();

      const items = await db.orderItem.findMany({
        where: {
          order: {
            AND: [validOrderWhere(), salesDateRangeWhere(fromDate, toDate)],
          },
          ...(category
            ? {
                product: {
                  category: {
                    OR: [
                      { slug: { equals: category, mode: "insensitive" } },
                      { name: { contains: category, mode: "insensitive" } },
                    ],
                  },
                },
              }
            : {}),
        },
        select: {
          orderId: true,
          productId: true,
          productName: true,
          quantity: true,
          unitPricePaise: true,
          unitMrpPaise: true,
          lineTotalPaise: true,
          product: {
            select: {
              slug: true,
              category: { select: { name: true } },
            },
          },
        },
      });

      const byProduct = new Map<
        string,
        {
          productName: string;
          slug: string | null;
          category: string;
          units: number;
          revenuePaise: number;
          mrpTotalPaise: number;
          orderIds: Set<string>;
        }
      >();

      for (const item of items) {
        const key = item.productId ?? `deleted:${item.productName}`;
        const entry = byProduct.get(key) ?? {
          productName: item.productName,
          slug: item.product?.slug ?? null,
          category: item.product?.category.name ?? "Uncategorized",
          units: 0,
          revenuePaise: 0,
          mrpTotalPaise: 0,
          orderIds: new Set<string>(),
        };
        entry.units += item.quantity;
        entry.revenuePaise += item.lineTotalPaise;
        entry.mrpTotalPaise += item.unitMrpPaise * item.quantity;
        entry.orderIds.add(item.orderId);
        byProduct.set(key, entry);
      }

      const products = Array.from(byProduct.values())
        .sort((a, b) => b.revenuePaise - a.revenuePaise)
        .slice(0, take)
        .map((p) => {
          const avgSellingPaise = p.units > 0 ? Math.round(p.revenuePaise / p.units) : 0;
          const avgMrpPaise = p.units > 0 ? Math.round(p.mrpTotalPaise / p.units) : 0;
          const avgDiscountPct =
            avgMrpPaise > 0
              ? Number((((avgMrpPaise - avgSellingPaise) / avgMrpPaise) * 100).toFixed(2))
              : 0;
          return {
            productName: p.productName,
            slug: p.slug,
            url: p.slug ? `https://aasthasilverandjewels.in/product/${p.slug}` : null,
            category: p.category,
            unitsSold: p.units,
            revenueInr: toInr(p.revenuePaise),
            orders: p.orderIds.size,
            avgSellingPriceInr: toInr(avgSellingPaise),
            avgDiscountVsMrpPct: Math.max(0, avgDiscountPct),
          };
        });

      return jsonToolResult({
        range: { from: fromIst, to: toIst, timezone: "Asia/Kolkata" },
        products,
      });
    },
  );

  // 8) list_products
  server.registerTool(
    "list_products",
    {
      description: `List products with canonical URL, category, MRP (INR), selling price (INR), discount %, available stock (sum of variant stockQuantity - reservedQuantity), salesCount, ratingAverage, ratingCount, and created date (IST). Max 100 rows per call. ${SCHEMA_CAVEATS}`,
      inputSchema: {
        category: z.string().optional().describe("Optional category slug or name filter."),
        status: z.enum(PRODUCT_STATUS_VALUES).optional().describe("Optional ProductStatus filter (DRAFT, ACTIVE, ARCHIVED)."),
        low_stock_below: z.number().int().min(0).optional().describe("Optional filter: only products with available stock <= this number."),
        limit: z.number().int().min(1).max(100).optional().describe("Max rows (1-100, default 50)."),
        offset: z.number().int().min(0).optional().describe("Pagination offset (default 0)."),
      },
    },
    async ({ category, status, low_stock_below, limit, offset }) => {
      const take = clampLimit(limit, 50);
      const skip = clampOffset(offset);
      const db = getMcpDb();

      const where: Prisma.ProductWhereInput = {
        ...(status ? { status: status as ProductStatus } : {}),
        ...(category
          ? {
              category: {
                OR: [
                  { slug: { equals: category, mode: "insensitive" } },
                  { name: { contains: category, mode: "insensitive" } },
                ],
              },
            }
          : {}),
      };

      const products = await db.product.findMany({
        where,
        orderBy: { createdAt: "desc" },
        select: {
          name: true,
          slug: true,
          status: true,
          mrpPaise: true,
          pricePaise: true,
          salesCount: true,
          ratingAverage: true,
          ratingCount: true,
          createdAt: true,
          category: { select: { name: true } },
          variants: {
            where: { isActive: true },
            select: { stockQuantity: true, reservedQuantity: true },
          },
        },
      });

      const mapped = products
        .map((p) => {
          const availableStock = p.variants.reduce(
            (sum, v) => sum + (v.stockQuantity - v.reservedQuantity),
            0,
          );
          const discountPct =
            p.mrpPaise > 0
              ? Number((((p.mrpPaise - p.pricePaise) / p.mrpPaise) * 100).toFixed(2))
              : 0;
          return {
            name: p.name,
            slug: p.slug,
            url: `https://aasthasilverandjewels.in/product/${p.slug}`,
            status: p.status,
            category: p.category.name,
            mrpInr: toInr(p.mrpPaise),
            priceInr: toInr(p.pricePaise),
            discountPct: Math.max(0, discountPct),
            availableStock,
            salesCount: p.salesCount,
            ratingAverage: Number(p.ratingAverage.toFixed(2)),
            ratingCount: p.ratingCount,
            createdAt: formatIstDateTime(p.createdAt),
          };
        })
        .filter((p) =>
          low_stock_below !== undefined ? p.availableStock <= low_stock_below : true,
        );

      const page = mapped.slice(skip, skip + take);

      return jsonToolResult({
        pagination: { total: mapped.length, limit: take, offset: skip },
        products: page,
      });
    },
  );

  // 10) abandoned_carts
  server.registerTool(
    "abandoned_carts",
    {
      description: `Abandoned carts in IST: carts with items, idle longer than idle_hours, with no valid order placed by that user after the cart's updatedAt. Returns logged-in carts (masked PII + optedIn) and guest cart summary counts. Max 100 logged-in carts per call. ${SCHEMA_CAVEATS}`,
      inputSchema: {
        from: z.string().optional().describe("Start date in IST for cart updatedAt (YYYY-MM-DD or ISO). Defaults to 30 days ago."),
        to: z.string().optional().describe("End date in IST for cart updatedAt (YYYY-MM-DD or ISO). Defaults to now."),
        idle_hours: z.number().min(0).optional().default(2).describe("Minimum hours since cart updatedAt (default 2)."),
        limit: z.number().int().min(1).max(100).optional().describe("Max logged-in cart rows (1-100, default 50)."),
        offset: z.number().int().min(0).optional().describe("Pagination offset for logged-in carts (default 0)."),
      },
    },
    async ({ from, to, idle_hours, limit, offset }) => {
      const { fromDate, toDate, fromIst, toIst } = parseIstRange(from, to);
      const take = clampLimit(limit, 50);
      const skip = clampOffset(offset);
      const idleCutoff = new Date(Date.now() - idle_hours * 60 * 60 * 1000);
      const effectiveTo = toDate < idleCutoff ? toDate : idleCutoff;
      const db = getMcpDb();

      const carts =
        effectiveTo < fromDate
          ? []
          : await db.cart.findMany({
              where: {
                updatedAt: { gte: fromDate, lte: effectiveTo },
                items: { some: {} },
              },
              orderBy: { updatedAt: "desc" },
              select: {
                userId: true,
                updatedAt: true,
                user: {
                  select: {
                    id: true,
                    name: true,
                    mobile: true,
                    email: true,
                    marketingOptIn: true,
                  },
                },
                items: {
                  select: {
                    quantity: true,
                    comboOfferId: true,
                    comboOffer: { select: { comboPricePaise: true, isActive: true } },
                    product: { select: { name: true, slug: true } },
                    variant: { select: { title: true, pricePaise: true } },
                  },
                },
              },
            });

      const loggedInUserIds = Array.from(
        new Set(carts.map((c) => c.userId).filter((id): id is string => Boolean(id))),
      );

      // Find latest valid order date per logged-in user
      const latestValidOrderByUser = new Map<string, number>();
      if (loggedInUserIds.length > 0) {
        const validOrders = await db.order.findMany({
          where: { userId: { in: loggedInUserIds }, ...validOrderWhere() },
          select: { userId: true, placedAt: true, createdAt: true },
        });
        for (const o of validOrders) {
          const ts = salesDate(o).getTime();
          const prev = latestValidOrderByUser.get(o.userId);
          if (!prev || ts > prev) latestValidOrderByUser.set(o.userId, ts);
        }
      }

      const loggedInAbandoned: Array<{
        customerKey: string;
        name: string | null;
        mobile: string | null;
        email: string | null;
        optedIn: boolean;
        items: Array<{ productName: string; slug: string; variant: string; qty: number }>;
        cartValueInr: number;
        lastUpdatedAt: string;
      }> = [];

      let guestCartCount = 0;
      let guestTotalItems = 0;
      let guestTotalValuePaise = 0;

      for (const cart of carts) {
        let cartValuePaise = 0;
        let totalQty = 0;
        const countedCombos = new Set<string>();

        for (const item of cart.items) {
          totalQty += item.quantity;
          if (item.comboOfferId && item.comboOffer?.isActive) {
            if (!countedCombos.has(item.comboOfferId)) {
              countedCombos.add(item.comboOfferId);
              cartValuePaise += item.comboOffer.comboPricePaise;
            }
          } else {
            cartValuePaise += item.variant.pricePaise * item.quantity;
          }
        }

        if (!cart.userId || !cart.user) {
          guestCartCount += 1;
          guestTotalItems += totalQty;
          guestTotalValuePaise += cartValuePaise;
          continue;
        }

        const latestOrderTs = latestValidOrderByUser.get(cart.userId);
        if (latestOrderTs && latestOrderTs > cart.updatedAt.getTime()) {
          // User already placed a valid order after updating this cart
          continue;
        }

        loggedInAbandoned.push({
          customerKey: customerKey(cart.user.id),
          name: maskName(cart.user.name),
          mobile: maskMobile(cart.user.mobile),
          email: maskEmail(cart.user.email),
          optedIn: cart.user.marketingOptIn,
          items: cart.items.map((i) => ({
            productName: i.product.name,
            slug: i.product.slug,
            variant: i.variant.title,
            qty: i.quantity,
          })),
          cartValueInr: toInr(cartValuePaise),
          lastUpdatedAt: formatIstDateTime(cart.updatedAt),
        });
      }

      const page = loggedInAbandoned.slice(skip, skip + take);

      return jsonToolResult({
        range: { from: fromIst, to: toIst, timezone: "Asia/Kolkata" },
        idleHours: idle_hours,
        loggedInSummary: {
          totalAbandonedCarts: loggedInAbandoned.length,
          totalAbandonedValueInr: toInr(
            loggedInAbandoned.reduce((s, c) => s + Math.round(c.cartValueInr * 100), 0),
          ),
        },
        guestSummary: {
          totalAbandonedCarts: guestCartCount,
          totalItems: guestTotalItems,
          totalAbandonedValueInr: toInr(guestTotalValuePaise),
        },
        pagination: { total: loggedInAbandoned.length, limit: take, offset: skip },
        loggedInCarts: page,
      });
    },
  );

  // 11) wishlist_top
  server.registerTool(
    "wishlist_top",
    {
      description: `Most-wishlisted products with wishlist count and how many of those wishlisting users later/also bought the product in a valid order. Max 100 rows. ${SCHEMA_CAVEATS}`,
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional().default(25).describe("Max rows (1-100, default 25)."),
      },
    },
    async ({ limit }) => {
      const take = clampLimit(limit, 25);
      const db = getMcpDb();

      const grouped = await db.wishlistItem.groupBy({
        by: ["productId"],
        _count: { _all: true },
        orderBy: { _count: { productId: "desc" } },
        take,
      });

      const productIds = grouped.map((g) => g.productId);
      if (productIds.length === 0) {
        return jsonToolResult({ products: [] });
      }

      const [products, wishlistUsers, boughtItems] = await Promise.all([
        db.product.findMany({
          where: { id: { in: productIds } },
          select: {
            id: true,
            name: true,
            slug: true,
            pricePaise: true,
            category: { select: { name: true } },
          },
        }),
        db.wishlistItem.findMany({
          where: { productId: { in: productIds } },
          select: { productId: true, userId: true },
        }),
        db.orderItem.findMany({
          where: {
            productId: { in: productIds },
            order: validOrderWhere(),
          },
          select: {
            productId: true,
            order: { select: { userId: true } },
          },
        }),
      ]);

      const productMap = new Map(products.map((p) => [p.id, p]));
      const wishUsersByProduct = new Map<string, Set<string>>();
      for (const w of wishlistUsers) {
        const set = wishUsersByProduct.get(w.productId) ?? new Set<string>();
        set.add(w.userId);
        wishUsersByProduct.set(w.productId, set);
      }

      const buyersByProduct = new Map<string, Set<string>>();
      for (const bi of boughtItems) {
        if (!bi.productId) continue;
        const set = buyersByProduct.get(bi.productId) ?? new Set<string>();
        set.add(bi.order.userId);
        buyersByProduct.set(bi.productId, set);
      }

      const result = grouped.map((g) => {
        const p = productMap.get(g.productId);
        const wishSet = wishUsersByProduct.get(g.productId) ?? new Set<string>();
        const buyerSet = buyersByProduct.get(g.productId) ?? new Set<string>();

        let wishlistersWhoBought = 0;
        for (const uid of wishSet) {
          if (buyerSet.has(uid)) wishlistersWhoBought += 1;
        }

        return {
          productName: p?.name ?? "Unknown",
          slug: p?.slug ?? "",
          url: p?.slug ? `https://aasthasilverandjewels.in/product/${p.slug}` : null,
          category: p?.category.name ?? null,
          priceInr: p ? toInr(p.pricePaise) : null,
          wishlistCount: g._count._all,
          wishlistersWhoBought,
          conversionPct:
            g._count._all > 0
              ? Number(((wishlistersWhoBought / g._count._all) * 100).toFixed(2))
              : 0,
        };
      });

      return jsonToolResult({ products: result });
    },
  );
}
