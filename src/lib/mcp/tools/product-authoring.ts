import "server-only";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { db } from "@/lib/db";
import { rupeesToPaise } from "@/lib/money";
import { slugify } from "@/lib/utils";
import { getMcpDb } from "@/lib/mcp/db";
import { jsonToolResult, toInr } from "@/lib/mcp/helpers";

const GENDER_VALUES = ["WOMEN", "MEN", "UNISEX", "KIDS"] as const;
const STATUS_VALUES = ["DRAFT", "ACTIVE", "ARCHIVED"] as const;

const variantSchema = z.object({
  title: z.string().trim().min(1).max(80),
  sku: z.string().trim().max(60).optional(),
  priceRupees: z.number().min(0).max(10_000_000),
  mrpRupees: z.number().min(0).max(10_000_000).optional(),
  stockQuantity: z.number().int().min(0).max(100_000).default(10),
  lowStockThreshold: z.number().int().min(0).max(1000).default(3),
  trackInventory: z.boolean().default(true),
  isActive: z.boolean().default(true),
});

async function resolveUniqueSlug(base: string, excludeId?: string): Promise<string> {
  const root = slugify(base) || "product";
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const candidate = attempt === 0 ? root : `${root}-${attempt + 1}`;
    const clash = await db.product.findUnique({
      where: { slug: candidate },
      select: { id: true },
    });
    if (!clash || clash.id === excludeId) return candidate;
  }
  return `${root}-${Date.now().toString(36)}`;
}

async function resolveUniqueSku(
  base: string,
  taken: Set<string>,
  excludeProductId?: string,
  excludeVariantId?: string,
): Promise<string> {
  const clean =
    base
      .toUpperCase()
      .replace(/[^A-Z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || `ASJ-${Date.now().toString(36).toUpperCase()}`;

  for (let attempt = 0; attempt < 50; attempt += 1) {
    const candidate = attempt === 0 ? clean : `${clean}-${attempt + 1}`;
    if (taken.has(candidate)) continue;

    const [pClash, vClash] = await Promise.all([
      db.product.findUnique({ where: { sku: candidate }, select: { id: true } }),
      db.productVariant.findUnique({ where: { sku: candidate }, select: { id: true } }),
    ]);

    const pOk = !pClash || pClash.id === excludeProductId;
    const vOk = !vClash || vClash.id === excludeVariantId;
    if (pOk && vOk) {
      taken.add(candidate);
      return candidate;
    }
  }

  const fallback = `${clean}-${Date.now().toString(36).toUpperCase()}`;
  taken.add(fallback);
  return fallback;
}

async function resolveCategoryId(categoryId?: string, categorySlug?: string) {
  if (categoryId) {
    const cat = await db.category.findUnique({
      where: { id: categoryId },
      select: { id: true, name: true, slug: true },
    });
    if (cat) return cat;
  }
  if (categorySlug) {
    const cat = await db.category.findFirst({
      where: {
        OR: [
          { slug: { equals: categorySlug, mode: "insensitive" } },
          { name: { equals: categorySlug, mode: "insensitive" } },
        ],
      },
      select: { id: true, name: true, slug: true },
    });
    if (cat) return cat;
  }
  return null;
}

function safeRevalidate(slug: string) {
  try {
    revalidatePath("/");
    revalidatePath("/shop");
    revalidatePath(`/product/${slug}`);
    revalidatePath("/admin/products");
  } catch {
    // Ignore outside Next.js render/action lifecycle
  }
}

function errorResult(message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: message }) }],
  };
}

export function registerProductAuthoringTools(server: McpServer) {
  // 16) list_categories (read-only helper for create_product / update_product)
  server.registerTool(
    "list_categories",
    {
      description:
        "List product categories (id, name, slug, isActive) so Claude can pick the right categoryId or categorySlug when creating or updating products.",
      inputSchema: {},
    },
    async () => {
      const mcpDb = getMcpDb();
      const categories = await mcpDb.category.findMany({
        orderBy: [{ position: "asc" }, { name: "asc" }],
        select: {
          id: true,
          name: true,
          slug: true,
          isActive: true,
          parentId: true,
        },
      });
      return jsonToolResult({ categories });
    },
  );

  // 17) create_product
  server.registerTool(
    "create_product",
    {
      description:
        "Create a new product in the store as instructed by the user. Defaults to DRAFT status unless status='ACTIVE' is explicitly requested. Records ownership in AuditLog ('mcp.product.create') so Claude can later edit it. Never deletes anything.",
      inputSchema: {
        name: z.string().trim().min(2).max(160).describe("Product title."),
        categoryId: z.string().optional().describe("Category ID (from list_categories)."),
        categorySlug: z.string().optional().describe("Category slug or name (alternative to categoryId)."),
        priceRupees: z.number().min(0).max(10_000_000).describe("Selling price in INR (used if variants array is omitted)."),
        mrpRupees: z.number().min(0).max(10_000_000).optional().describe("MRP in INR (defaults to priceRupees)."),
        stockQuantity: z.number().int().min(0).max(100_000).optional().default(10).describe("Initial stock quantity (default 10)."),
        status: z.enum(["DRAFT", "ACTIVE"]).optional().default("DRAFT").describe("Product status: DRAFT (default) or ACTIVE."),
        sku: z.string().trim().max(60).optional().describe("Optional SKU (auto-generated if omitted)."),
        shortDescription: z.string().trim().max(300).optional(),
        description: z.string().max(20_000).optional().describe("Full description (plain text or HTML)."),
        tags: z.array(z.string().trim().max(40)).max(30).optional().default([]),
        taxPercent: z.number().min(0).max(50).optional().default(3),
        silverPurity: z.string().trim().max(80).optional().default("925 Sterling Silver"),
        silverWeightGram: z.number().min(0).max(100_000).nullable().optional(),
        dimensions: z.string().trim().max(120).optional(),
        finish: z.string().trim().max(80).optional(),
        plating: z.string().trim().max(80).optional(),
        stoneType: z.string().trim().max(80).optional(),
        stoneColour: z.string().trim().max(80).optional(),
        occasion: z.array(z.string().trim().max(40)).max(20).optional().default([]),
        gender: z.enum(GENDER_VALUES).nullable().optional(),
        isAdjustable: z.boolean().optional().default(false),
        isFeatured: z.boolean().optional().default(false),
        seoTitle: z.string().trim().max(140).optional(),
        seoDescription: z.string().trim().max(300).optional(),
        variants: z
          .array(variantSchema)
          .min(1)
          .max(20)
          .optional()
          .describe("Optional list of variants. If omitted, creates a single 'Standard' variant."),
      },
    },
    async (input) => {
      const category = await resolveCategoryId(input.categoryId, input.categorySlug);
      if (!category) {
        return errorResult(
          "Valid categoryId or categorySlug is required. Call list_categories first to see available categories.",
        );
      }

      const slug = await resolveUniqueSlug(input.name);
      const takenSkus = new Set<string>();
      const productSku = await resolveUniqueSku(
        input.sku || `ASJ-${slug.slice(0, 20)}`,
        takenSkus,
      );

      const rawVariants =
        input.variants && input.variants.length > 0
          ? input.variants
          : [
              {
                title: "Standard",
                priceRupees: input.priceRupees,
                mrpRupees: input.mrpRupees ?? input.priceRupees,
                stockQuantity: input.stockQuantity,
                lowStockThreshold: 3,
                trackInventory: true,
                isActive: true,
              },
            ];

      const resolvedVariants: Array<{
        title: string;
        sku: string;
        pricePaise: number;
        mrpPaise: number;
        stockQuantity: number;
        lowStockThreshold: number;
        trackInventory: boolean;
        isActive: boolean;
        position: number;
      }> = [];
      for (let i = 0; i < rawVariants.length; i += 1) {
        const v = rawVariants[i];
        const vSku = await resolveUniqueSku(
          v.sku || (rawVariants.length === 1 ? `${productSku}-STD` : `${productSku}-${i + 1}`),
          takenSkus,
        );
        const pricePaise = rupeesToPaise(v.priceRupees);
        const mrpPaise = Math.max(pricePaise, rupeesToPaise(v.mrpRupees ?? v.priceRupees));
        resolvedVariants.push({
          title: v.title,
          sku: vSku,
          pricePaise,
          mrpPaise,
          stockQuantity: v.stockQuantity,
          lowStockThreshold: v.lowStockThreshold,
          trackInventory: v.trackInventory,
          isActive: v.isActive,
          position: i,
        });
      }

      const cheapest = resolvedVariants.reduce((min, v) =>
        v.pricePaise < min.pricePaise ? v : min,
      );

      const created = await db.$transaction(async (tx) => {
        const product = await tx.product.create({
          data: {
            name: input.name,
            slug,
            sku: productSku,
            categoryId: category.id,
            status: input.status,
            isFeatured: input.isFeatured,
            publishedAt: input.status === "ACTIVE" ? new Date() : null,
            mrpPaise: cheapest.mrpPaise,
            pricePaise: cheapest.pricePaise,
            taxPercent: input.taxPercent,
            shortDescription: input.shortDescription ?? null,
            description: input.description ?? null,
            tags: input.tags,
            silverPurity: input.silverPurity ?? null,
            silverWeightGram: input.silverWeightGram ?? null,
            dimensions: input.dimensions ?? null,
            finish: input.finish ?? null,
            plating: input.plating ?? null,
            stoneType: input.stoneType ?? null,
            stoneColour: input.stoneColour ?? null,
            occasion: input.occasion,
            gender: input.gender ?? null,
            isAdjustable: input.isAdjustable,
            seoTitle: input.seoTitle ?? null,
            seoDescription: input.seoDescription ?? null,
            variants: {
              create: resolvedVariants,
            },
          },
          select: {
            id: true,
            name: true,
            slug: true,
            sku: true,
            status: true,
            pricePaise: true,
            mrpPaise: true,
            variants: {
              select: {
                id: true,
                title: true,
                sku: true,
                pricePaise: true,
                mrpPaise: true,
                stockQuantity: true,
              },
            },
          },
        });

        for (const v of product.variants) {
          if (v.stockQuantity > 0) {
            await tx.stockMovement.create({
              data: {
                variantId: v.id,
                delta: v.stockQuantity,
                balance: v.stockQuantity,
                reason: "INITIAL_MCP",
              },
            });
          }
        }

        await tx.auditLog.create({
          data: {
            action: "mcp.product.create",
            entityType: "Product",
            entityId: product.id,
            changes: {
              source: "claude_mcp",
              name: product.name,
              slug: product.slug,
              status: product.status,
            },
          },
        });

        return product;
      });

      safeRevalidate(created.slug);

      return jsonToolResult({
        ok: true,
        createdBy: "claude_mcp",
        product: {
          id: created.id,
          name: created.name,
          slug: created.slug,
          url: `https://aasthasilverandjewels.in/product/${created.slug}`,
          sku: created.sku,
          status: created.status,
          category: category.name,
          priceInr: toInr(created.pricePaise),
          mrpInr: toInr(created.mrpPaise),
          variants: created.variants.map((v) => ({
            id: v.id,
            title: v.title,
            sku: v.sku,
            priceInr: toInr(v.pricePaise),
            mrpInr: toInr(v.mrpPaise),
            stockQuantity: v.stockQuantity,
          })),
        },
      });
    },
  );

  // 18) update_product (STRICTLY restricted to products created by Claude; never deletes)
  server.registerTool(
    "update_product",
    {
      description:
        "Edit or update a product that was previously created by Claude (via create_product). Refuses to modify products created by staff/admin. Never deletes products or variants.",
      inputSchema: {
        productId: z.string().optional().describe("Product ID to update."),
        slug: z.string().optional().describe("Product slug to update (alternative to productId)."),
        name: z.string().trim().min(2).max(160).optional(),
        categoryId: z.string().optional(),
        categorySlug: z.string().optional(),
        status: z.enum(STATUS_VALUES).optional(),
        priceRupees: z.number().min(0).max(10_000_000).optional().describe("Updates default/single variant selling price in INR."),
        mrpRupees: z.number().min(0).max(10_000_000).optional().describe("Updates default/single variant MRP in INR."),
        stockQuantity: z.number().int().min(0).max(100_000).optional().describe("Updates default/single variant stock quantity."),
        shortDescription: z.string().trim().max(300).optional(),
        description: z.string().max(20_000).optional(),
        tags: z.array(z.string().trim().max(40)).max(30).optional(),
        silverPurity: z.string().trim().max(80).optional(),
        silverWeightGram: z.number().min(0).max(100_000).nullable().optional(),
        dimensions: z.string().trim().max(120).optional(),
        finish: z.string().trim().max(80).optional(),
        plating: z.string().trim().max(80).optional(),
        stoneType: z.string().trim().max(80).optional(),
        stoneColour: z.string().trim().max(80).optional(),
        occasion: z.array(z.string().trim().max(40)).max(20).optional(),
        gender: z.enum(GENDER_VALUES).nullable().optional(),
        isAdjustable: z.boolean().optional(),
        isFeatured: z.boolean().optional(),
        seoTitle: z.string().trim().max(140).optional(),
        seoDescription: z.string().trim().max(300).optional(),
      },
    },
    async (input) => {
      if (!input.productId && !input.slug) {
        return errorResult("Provide either productId or slug to identify the product.");
      }

      const existing = await db.product.findFirst({
        where: input.productId ? { id: input.productId } : { slug: input.slug },
        select: {
          id: true,
          slug: true,
          publishedAt: true,
          variants: {
            orderBy: { position: "asc" },
            select: { id: true, title: true, pricePaise: true, mrpPaise: true, stockQuantity: true, isActive: true },
          },
        },
      });

      if (!existing) {
        return errorResult("Product not found.");
      }

      // Strict ownership check: only products created via Claude MCP may be edited
      const ownership = await db.auditLog.findFirst({
        where: {
          entityType: "Product",
          entityId: existing.id,
          action: "mcp.product.create",
        },
        select: { id: true },
      });

      if (!ownership) {
        return errorResult(
          "Permission denied: Claude can only edit products that were created by Claude.",
        );
      }

      let resolvedCategoryId: string | undefined;
      if (input.categoryId || input.categorySlug) {
        const cat = await resolveCategoryId(input.categoryId, input.categorySlug);
        if (!cat) return errorResult("Specified category not found.");
        resolvedCategoryId = cat.id;
      }

      const updated = await db.$transaction(async (tx) => {
        if (
          (input.priceRupees !== undefined ||
            input.mrpRupees !== undefined ||
            input.stockQuantity !== undefined) &&
          existing.variants.length > 0
        ) {
          const target = existing.variants[0];
          const newPricePaise =
            input.priceRupees !== undefined
              ? rupeesToPaise(input.priceRupees)
              : target.pricePaise;
          const newMrpPaise =
            input.mrpRupees !== undefined
              ? Math.max(newPricePaise, rupeesToPaise(input.mrpRupees))
              : Math.max(newPricePaise, target.mrpPaise);
          const newStock =
            input.stockQuantity !== undefined
              ? input.stockQuantity
              : target.stockQuantity;
          const stockDelta = newStock - target.stockQuantity;

          await tx.productVariant.update({
            where: { id: target.id },
            data: {
              pricePaise: newPricePaise,
              mrpPaise: newMrpPaise,
              stockQuantity: newStock,
            },
          });

          if (stockDelta !== 0) {
            await tx.stockMovement.create({
              data: {
                variantId: target.id,
                delta: stockDelta,
                balance: newStock,
                reason: "MCP_UPDATE",
              },
            });
          }
        }

        const refreshedVariants = await tx.productVariant.findMany({
          where: { productId: existing.id, isActive: true },
          select: { pricePaise: true, mrpPaise: true },
        });
        const cheapest =
          refreshedVariants.length > 0
            ? refreshedVariants.reduce((min, v) =>
                v.pricePaise < min.pricePaise ? v : min,
              )
            : null;

        const product = await tx.product.update({
          where: { id: existing.id },
          data: {
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(resolvedCategoryId ? { categoryId: resolvedCategoryId } : {}),
            ...(input.status !== undefined
              ? {
                  status: input.status,
                  ...(input.status === "ACTIVE" && !existing.publishedAt
                    ? { publishedAt: new Date() }
                    : {}),
                }
              : {}),
            ...(input.shortDescription !== undefined
              ? { shortDescription: input.shortDescription }
              : {}),
            ...(input.description !== undefined ? { description: input.description } : {}),
            ...(input.tags !== undefined ? { tags: input.tags } : {}),
            ...(input.silverPurity !== undefined ? { silverPurity: input.silverPurity } : {}),
            ...(input.silverWeightGram !== undefined
              ? { silverWeightGram: input.silverWeightGram }
              : {}),
            ...(input.dimensions !== undefined ? { dimensions: input.dimensions } : {}),
            ...(input.finish !== undefined ? { finish: input.finish } : {}),
            ...(input.plating !== undefined ? { plating: input.plating } : {}),
            ...(input.stoneType !== undefined ? { stoneType: input.stoneType } : {}),
            ...(input.stoneColour !== undefined ? { stoneColour: input.stoneColour } : {}),
            ...(input.occasion !== undefined ? { occasion: input.occasion } : {}),
            ...(input.gender !== undefined ? { gender: input.gender } : {}),
            ...(input.isAdjustable !== undefined ? { isAdjustable: input.isAdjustable } : {}),
            ...(input.isFeatured !== undefined ? { isFeatured: input.isFeatured } : {}),
            ...(input.seoTitle !== undefined ? { seoTitle: input.seoTitle } : {}),
            ...(input.seoDescription !== undefined
              ? { seoDescription: input.seoDescription }
              : {}),
            ...(cheapest
              ? { pricePaise: cheapest.pricePaise, mrpPaise: cheapest.mrpPaise }
              : {}),
          },
          select: {
            id: true,
            name: true,
            slug: true,
            sku: true,
            status: true,
            pricePaise: true,
            mrpPaise: true,
          },
        });

        await tx.auditLog.create({
          data: {
            action: "mcp.product.update",
            entityType: "Product",
            entityId: product.id,
            changes: {
              source: "claude_mcp",
              updatedKeys: Object.keys(input).filter(
                (k) => k !== "productId" && k !== "slug",
              ),
            },
          },
        });

        return product;
      });

      safeRevalidate(updated.slug);

      return jsonToolResult({
        ok: true,
        product: {
          id: updated.id,
          name: updated.name,
          slug: updated.slug,
          url: `https://aasthasilverandjewels.in/product/${updated.slug}`,
          sku: updated.sku,
          status: updated.status,
          priceInr: toInr(updated.pricePaise),
          mrpInr: toInr(updated.mrpPaise),
        },
      });
    },
  );
}
