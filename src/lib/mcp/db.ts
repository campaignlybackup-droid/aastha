import "server-only";

import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma/client";

/**
 * Isolated, read-only Prisma client for the MCP server.
 *
 * Uses DATABASE_URL_READONLY (backed by the `mcp_readonly` PostgreSQL role
 * with `default_transaction_read_only = on` and `statement_timeout = '15s'`).
 * Never reuses or modifies the main application Prisma client in src/lib/db.ts.
 */

const globalForMcpPrisma = globalThis as unknown as {
  mcpPrisma: PrismaClient | undefined;
};

function createMcpClient(): PrismaClient {
  const connectionString = process.env.DATABASE_URL_READONLY;
  if (!connectionString) {
    throw new Error(
      "DATABASE_URL_READONLY is not set. Configure the read-only Supabase pooler URL.",
    );
  }

  const adapter = new PrismaPg({
    connectionString,
    max: 3,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 15_000,
    maxLifetimeSeconds: 300,
  });

  return new PrismaClient({
    adapter,
    log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
  });
}

export function getMcpDb(): PrismaClient {
  if (!globalForMcpPrisma.mcpPrisma) {
    globalForMcpPrisma.mcpPrisma = createMcpClient();
  }
  return globalForMcpPrisma.mcpPrisma;
}
