/**
 * Generic per-surface request tools. These give complete coverage of every Hetzner
 * endpoint, including ones without a curated wrapper, while still enforcing the
 * read-only and cost guards.
 */
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { HetznerConfig, SurfaceName } from "../config.js";
import { hetznerRequest } from "../http.js";
import { classifyCost, classifyDestructive, cloudServerPriceNote, inferenceTokenPriceNote, normalizeCostPath } from "../cost.js";
import { isWrite, normalizeMethod } from "../security.js";
import { resultBlocks } from "../format.js";
import { waitForActions, actionBlocks, anyActionFailed } from "../actions.js";
import { HetznerApiError } from "../errors.js";
import { oneLine } from "../text.js";
import { destructive } from "./annotations.js";

// Only messages we wrote go back to the model; anything else could echo input or a secret.
function errorText(err: unknown): string {
  if (err instanceof HetznerApiError) return `Error: ${oneLine(err.message, 300)}`;
  if (err instanceof Error && /^(path |unsupported HTTP method)/.test(err.message)) return `Error: ${oneLine(err.message, 160)}`;
  return "Error: the request failed before Hetzner answered.";
}

interface ToolText {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

/** ID or name of the inference token type on a create body. Anything else is ignored. */
function inferenceTokenTypeArg(body: unknown): string | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const raw = (body as { inference_token_type?: unknown }).inference_token_type;
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed ? trimmed : undefined;
}

function textResult(value: unknown, isError = false): ToolText {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return { content: [{ type: "text", text }], isError };
}

const CONTRIBUTE_HINT =
  "If an endpoint you need is missing or misbehaving, use the contribute_or_report tool to open a prefilled issue or pull request.";

const SURFACE_LABEL: Record<SurfaceName, string> = {
  cloud: "Hetzner Cloud (api.hetzner.cloud)",
  storagebox: "Hetzner Storage Box and Inference (api.hetzner.com)",
  robot: "Hetzner Robot dedicated servers (robot-ws.your-server.de)",
};

function registerOne(server: McpServer, cfg: HetznerConfig, surface: SurfaceName): void {
  server.registerTool(
    `${surface}_request`,
    {
      annotations: destructive,
      title: `${surface} raw request`,
      description:
        `Call any ${SURFACE_LABEL[surface]} endpoint directly. Use a relative path like /servers. ` +
        `Reads are free. Writes obey the read-only and cost guards. ${CONTRIBUTE_HINT}`,
      inputSchema: {
        method: z
          .enum(["GET", "POST", "PUT", "PATCH", "DELETE"])
          .optional()
          .describe("HTTP method. Defaults to GET."),
        path: z.string().min(1).describe("Relative API path, for example /servers or /servers/123."),
        query: z
          .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
          .optional()
          .describe("Query string parameters."),
        body: z
          .union([z.record(z.string(), z.unknown()), z.string()])
          .optional()
          .describe(
            "Request body for write methods, as a JSON object, for example " +
              '{"name":"web1","type":"spread"}. A JSON string is also accepted and parsed.',
          ),
        confirm: z
          .boolean()
          .optional()
          .describe("Must be true to create a billed resource. Reads and free resources do not need it."),
        verbose: z
          .boolean()
          .optional()
          .describe("Return the full payload. Default false returns a compact, token-efficient view."),
      },
    },
    async (args) => {
      try {
        const method = normalizeMethod(args.method);
        // Accept a JSON string body and parse it to an object, so any MCP client
        // works whether it forwards the body as an object or a JSON string.
        let bodyVal: unknown = args.body;
        if (typeof bodyVal === "string") {
          const trimmed = bodyVal.trim();
          if (trimmed.length > 0) {
            try {
              bodyVal = JSON.parse(trimmed);
            } catch {
              return textResult(
                `Error: the body was a string but not valid JSON. Pass a JSON object, for example {"name":"web1"}.`,
                true,
              );
            }
          }
        }
        if (isWrite(method) && cfg.readOnly) {
          return textResult(
            `Refused. The server is in read-only mode (HETZNER_MCP_READONLY=1), so ${method} requests are not allowed.`,
            true,
          );
        }
        if (isWrite(method)) {
          const cost = classifyCost(surface, method, args.path);
          if (cost.billed) {
            if (!cfg.allowBilled) {
              return textResult(
                `Blocked. Billed creation is disabled. Set HETZNER_MCP_ALLOW_BILLED=1 to allow billed creates with confirm. ${cost.reason}.`,
                true,
              );
            }
            if (args.confirm !== true) {
              let note = "";
              const cleanPath = normalizeCostPath(args.path);
              if (surface === "cloud" && cleanPath === "/servers") {
                const body = bodyVal as { server_type?: string } | undefined;
                const priced = await cloudServerPriceNote(cfg, body?.server_type);
                if (priced) note = " " + priced;
              }
              if (surface === "storagebox" && cleanPath === "/inference_tokens") {
                note = " " + (await inferenceTokenPriceNote(cfg, inferenceTokenTypeArg(bodyVal)));
              }
              return textResult(
                `COST GUARD. ${cost.reason}. This costs money. Re-run with confirm set to true to proceed.${note}`,
                true,
              );
            }
          }
          const destructive = classifyDestructive(method, args.path, bodyVal);
          if (destructive.destructive && args.confirm !== true) {
            return textResult(
              `DESTRUCTIVE GUARD. ${destructive.reason}. Re-run with confirm set to true to proceed.`,
              true,
            );
          }
        }
        const result = await hetznerRequest(cfg, {
          surface,
          method,
          path: args.path,
          query: args.query,
          body: bodyVal,
        });
        const actions = surface === "cloud" && isWrite(method) ? await waitForActions(cfg, result) : [];
        return {
          content: [...resultBlocks(result, args.verbose ?? false), ...actionBlocks(actions)],
          isError: anyActionFailed(actions),
        };
      } catch (err) {
        return textResult(errorText(err), true);
      }
    },
  );
}

export function registerGenericTools(server: McpServer, cfg: HetznerConfig): void {
  registerOne(server, cfg, "cloud");
  registerOne(server, cfg, "storagebox");
  registerOne(server, cfg, "robot");
}
