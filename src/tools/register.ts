// Every tool the server exposes, in one place, so the server and the token-budget test match.
// HETZNER_MCP_TOOLS=lean skips the 27 list shortcuts; cloud_request GET covers the same reads.
// HETZNER_MCP_READONLY=1 (cfg.readOnly) skips the curated write tools. They only write.
// The three generic request tools stay: a GET is a read, and they still refuse write methods.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { HetznerConfig } from "../config.js";
import { registerGenericTools } from "./generic.js";
import { registerReadTools } from "./resources.js";
import { registerWriteTools } from "./write.js";
import { registerCloudWriteTools } from "./write-cloud.js";
import { registerContributeTool } from "./contribute.js";
import { registerMapTool } from "./map.js";
import { registerAuditTool } from "./audit.js";
import { registerCapacityTool } from "./capacity.js";
import { registerSpendTool } from "./spend.js";

export function isLean(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.HETZNER_MCP_TOOLS === "lean";
}

export function registerAllTools(server: McpServer, cfg: HetznerConfig, env: NodeJS.ProcessEnv = process.env): void {
  registerGenericTools(server, cfg);
  if (!isLean(env)) registerReadTools(server, cfg);
  // Hidden here, not merely refused: create, delete, attach, detach, and assign.
  // write.ts and write-cloud.ts still refuse when readOnly is set, if a caller registers them.
  if (!cfg.readOnly) {
    registerWriteTools(server, cfg);
    registerCloudWriteTools(server, cfg);
  }
  registerContributeTool(server);
  registerMapTool(server, cfg);
  registerAuditTool(server, cfg);
  registerCapacityTool(server, cfg);
  registerSpendTool(server, cfg);
}
