import "server-only";

import type { Prisma } from "@/generated/prisma/client";
import type { OrderStatus, PaymentStatus } from "@/generated/prisma/enums";

export const SCHEMA_CAVEATS =
  "Caveats: no deliveredAt column exists (DELIVERED time ≈ updatedAt); Product.viewCount is not populated; no UTM/signup source data is stored yet.";

export const VALID_ORDER_STATUSES: OrderStatus[] = [
  "CONFIRMED",
  "PACKED",
  "SHIPPED",
  "DELIVERED",
];

export const VALID_PAYMENT_STATUSES: PaymentStatus[] = [
  "PAID",
  "AUTHORIZED",
  "PARTIALLY_REFUNDED",
];

export const EXCLUDED_NON_REVENUE_STATUSES: OrderStatus[] = [
  "PENDING",
  "CANCELLED",
  "RETURN_REQUESTED",
  "RETURNED",
  "REFUNDED",
];

export function validOrderWhere(): Prisma.OrderWhereInput {
  return {
    status: { in: VALID_ORDER_STATUSES },
    paymentStatus: { in: VALID_PAYMENT_STATUSES },
  };
}

/** Convert integer paise to INR rupees (2 decimal places). */
export function toInr(paise: number | null | undefined): number {
  return Number(((paise ?? 0) / 100).toFixed(2));
}

export function clampLimit(limit?: number, defaultLimit = 50): number {
  if (limit === undefined || Number.isNaN(limit)) return defaultLimit;
  return Math.min(100, Math.max(1, Math.floor(limit)));
}

export function clampOffset(offset?: number): number {
  if (offset === undefined || Number.isNaN(offset)) return 0;
  return Math.max(0, Math.floor(offset));
}

/** Parse a date input in IST (Asia/Kolkata, +05:30). */
function parseIstBoundary(value: string, bound: "start" | "end"): Date {
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const suffix = bound === "start" ? "T00:00:00.000+05:30" : "T23:59:59.999+05:30";
    const parsed = new Date(`${trimmed}${suffix}`);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid date: "${value}". Use YYYY-MM-DD or ISO-8601.`);
  }
  return parsed;
}

/** Returns [fromDate, toDate] in UTC corresponding to IST boundaries. Defaults to last 30 days. */
export function parseIstRange(from?: string, to?: string): {
  fromDate: Date;
  toDate: Date;
  fromIst: string;
  toIst: string;
} {
  const now = new Date();
  const toDate = to ? parseIstBoundary(to, "end") : now;
  const fromDate = from
    ? parseIstBoundary(from, "start")
    : new Date(toDate.getTime() - 30 * 24 * 60 * 60 * 1000);

  return {
    fromDate,
    toDate,
    fromIst: formatIstDateTime(fromDate),
    toIst: formatIstDateTime(toDate),
  };
}

export function formatIstDate(date: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const y = parts.find((p) => p.type === "year")?.value ?? "1970";
  const m = parts.find((p) => p.type === "month")?.value ?? "01";
  const d = parts.find((p) => p.type === "day")?.value ?? "01";
  return `${y}-${m}-${d}`;
}

export function formatIstDateTime(date: Date): string {
  const formatted = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(date);
  return `${formatted} IST`;
}

export function getIstBucket(
  date: Date,
  groupBy: "day" | "week" | "month",
): string {
  const dateStr = formatIstDate(date); // YYYY-MM-DD in IST
  if (groupBy === "day") return dateStr;
  if (groupBy === "month") return dateStr.slice(0, 7);

  // Week bucket: Monday-based week start date in IST
  const [y, m, d] = dateStr.split("-").map(Number);
  const utcMid = new Date(Date.UTC(y, m - 1, d));
  const dayOfWeek = utcMid.getUTCDay(); // 0=Sun..6=Sat
  const diffToMonday = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
  utcMid.setUTCDate(utcMid.getUTCDate() + diffToMonday);
  return utcMid.toISOString().slice(0, 10);
}

/** Sales date = placedAt, falling back to createdAt when placedAt is null. */
export function salesDate(order: {
  placedAt: Date | null;
  createdAt: Date;
}): Date {
  return order.placedAt ?? order.createdAt;
}

export function salesDateRangeWhere(
  fromDate: Date,
  toDate: Date,
): Prisma.OrderWhereInput {
  return {
    OR: [
      { placedAt: { gte: fromDate, lte: toDate } },
      { placedAt: null, createdAt: { gte: fromDate, lte: toDate } },
    ],
  };
}

export function derivePaymentType(
  internalNote: string | null | undefined,
  paymentStatus: PaymentStatus,
): "partial_cod" | "prepaid" | string {
  if (internalNote?.includes("[PARTIAL_COD]")) return "partial_cod";
  if (paymentStatus === "PAID") return "prepaid";
  return paymentStatus.toLowerCase();
}

export function isExpressDelivery(
  internalNote: string | null | undefined,
  shippingPaise: number,
): boolean {
  return Boolean(internalNote?.includes("[EXPRESS_DELIVERY]")) || shippingPaise >= 10000;
}

export function jsonToolResult(data: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}
