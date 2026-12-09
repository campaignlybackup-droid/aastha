import "server-only";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerRegistrationTools } from "@/lib/mcp/tools/registrations";
import { registerOrderTools } from "@/lib/mcp/tools/orders";
import { registerCatalogTools } from "@/lib/mcp/tools/catalog";
import { registerTrackingTools } from "@/lib/mcp/tools/tracking";
import { registerProductAuthoringTools } from "@/lib/mcp/tools/product-authoring";

/**
 * Creates a fresh stateless MCP server instance with all 15 read-only
 * marketing & analytics tools plus Claude-owned product authoring tools.
 */
export function createMcpServer(): McpServer {
  const server = new McpServer({
    name: "aastha-silver-jewels-analytics",
    version: "1.0.0",
  });

  registerRegistrationTools(server);
  registerOrderTools(server);
  registerCatalogTools(server);
  registerTrackingTools(server);
  registerProductAuthoringTools(server);

  return server;
}
