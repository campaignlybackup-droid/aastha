import "server-only";

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getMcpDb } from "@/lib/mcp/db";
import {
  SCHEMA_CAVEATS,
  formatIstDateTime,
  jsonToolResult,
  parseIstRange,
  salesDate,
  salesDateRangeWhere,
  validOrderWhere,
} from "@/lib/mcp/helpers";

export function registerTrackingTools(server: McpServer) {
  // 15) tracking_health
  server.registerTool(
    "tracking_health",
    {
      description: `Check Meta Conversions API (CAPI) Purchase tracking health: compares valid orders vs orders with metaCapiSentAt populated, returns % sent to Meta CAPI, and lists up to 50 orderNumbers missing metaCapiSentAt. ${SCHEMA_CAVEATS}`,
      inputSchema: {
        from: z.string().optional().describe("Start date in IST (YYYY-MM-DD or ISO). Defaults to 30 days ago."),
        to: z.string().optional().describe("End date in IST (YYYY-MM-DD or ISO). Defaults to now."),
      },
    },
    async ({ from, to }) => {
      const { fromDate, toDate, fromIst, toIst } = parseIstRange(from, to);
      const db = getMcpDb();

      const validWhere = {
        AND: [validOrderWhere(), salesDateRangeWhere(fromDate, toDate)],
      };

      const [totalValidOrders, sentCount, missingOrders] = await Promise.all([
        db.order.count({ where: validWhere }),
        db.order.count({
          where: { ...validWhere, metaCapiSentAt: { not: null } },
        }),
        db.order.findMany({
          where: { ...validWhere, metaCapiSentAt: null },
          orderBy: { createdAt: "desc" },
          take: 50,
          select: {
            orderNumber: true,
            status: true,
            paymentStatus: true,
            placedAt: true,
            createdAt: true,
          },
        }),
      ]);

      const sentPct =
        totalValidOrders > 0
          ? Number(((sentCount / totalValidOrders) * 100).toFixed(2))
          : 0;

      return jsonToolResult({
        range: { from: fromIst, to: toIst, timezone: "Asia/Kolkata" },
        validOrders: totalValidOrders,
        capiSentCount: sentCount,
        capiMissingCount: totalValidOrders - sentCount,
        capiSentPct: sentPct,
        missingOrderNumbers: missingOrders.map((o) => ({
          orderNumber: o.orderNumber,
          status: o.status,
          paymentStatus: o.paymentStatus,
          date: formatIstDateTime(salesDate(o)),
        })),
      });
    },
  );
}
