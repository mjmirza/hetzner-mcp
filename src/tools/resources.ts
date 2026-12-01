/**
 * Curated read tools, generated from a declarative table to stay lean.
 * Every entry is a free GET. Optional id fetches a single resource.
 * Responses are compact by default for token efficiency, verbose on request.
 */
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { HetznerConfig, SurfaceName } from "../config.js";
import { hetznerRequest } from "../http.js";
import { resultBlocks } from "../format.js";
import { readOnly } from "./annotations.js";

interface ReadDef {
  surface: SurfaceName;
  name: string;
  path: string;
  desc: string;
  paginated: boolean;
  /** Sub-resource under a required id, for example /members under /networks/{id}. */
  sub?: string;
}

const READS: ReadDef[] = [
  { surface: "cloud", name: "cloud_list_servers", path: "/servers", desc: "List cloud servers", paginated: true },
  { surface: "cloud", name: "cloud_list_ssh_keys", path: "/ssh_keys", desc: "List SSH keys", paginated: true },
  { surface: "cloud", name: "cloud_list_networks", path: "/networks", desc: "List private networks", paginated: true },
  { surface: "cloud", name: "cloud_list_firewalls", path: "/firewalls", desc: "List firewalls", paginated: true },
  { surface: "cloud", name: "cloud_list_volumes", path: "/volumes", desc: "List volumes", paginated: true },
  { surface: "cloud", name: "cloud_list_load_balancers", path: "/load_balancers", desc: "List load balancers", paginated: true },
  { surface: "cloud", name: "cloud_list_floating_ips", path: "/floating_ips", desc: "List floating IPs", paginated: true },
  { surface: "cloud", name: "cloud_list_primary_ips", path: "/primary_ips", desc: "List primary IPs", paginated: true },
  { surface: "cloud", name: "cloud_list_placement_groups", path: "/placement_groups", desc: "List placement groups", paginated: true },
  { surface: "cloud", name: "cloud_list_certificates", path: "/certificates", desc: "List certificates", paginated: true },
  { surface: "cloud", name: "cloud_list_images", path: "/images", desc: "List images", paginated: true },
  { surface: "cloud", name: "cloud_list_isos", path: "/isos", desc: "List ISOs", paginated: true },
  { surface: "cloud", name: "cloud_list_dns_zones", path: "/zones", desc: "List DNS zones, part of the Cloud API", paginated: true },
  { surface: "cloud", name: "cloud_list_server_types", path: "/server_types", desc: "List server types and specs", paginated: true },
  { surface: "cloud", name: "cloud_list_load_balancer_types", path: "/load_balancer_types", desc: "List load balancer types", paginated: true },
  { surface: "cloud", name: "cloud_list_locations", path: "/locations", desc: "List locations", paginated: true },
  { surface: "cloud", name: "cloud_list_network_members", path: "/networks", sub: "/members", desc: "List everything attached to a private network. Pass the network id", paginated: true },
  { surface: "cloud", name: "cloud_get_pricing", path: "/pricing", desc: "Get full pricing for the account currency", paginated: false },
  { surface: "storagebox", name: "storagebox_list", path: "/storage_boxes", desc: "List storage boxes", paginated: true },
  { surface: "storagebox", name: "storagebox_list_types", path: "/storage_box_types", desc: "List storage box types", paginated: true },
  // Inference management is on api.hetzner.com, same host and token as Storage Box.
  // Names start with inference_ so they stay distinct from storagebox_list. Lean mode skips this whole table.
  { surface: "storagebox", name: "inference_list_models", path: "/inference_models", desc: "List inference models and prices. Does not run inference", paginated: true },
  { surface: "storagebox", name: "inference_list_token_types", path: "/inference_token_types", desc: "List inference token types. A type with available false cannot create new tokens", paginated: true },
  { surface: "storagebox", name: "inference_list_tokens", path: "/inference_tokens", desc: "List inference tokens", paginated: true },
  { surface: "robot", name: "robot_list_servers", path: "/server", desc: "List dedicated servers", paginated: false },
  { surface: "robot", name: "robot_list_ips", path: "/ip", desc: "List single IPs", paginated: false },
  { surface: "robot", name: "robot_list_subnets", path: "/subnet", desc: "List subnets", paginated: false },
  { surface: "robot", name: "robot_list_vswitches", path: "/vswitch", desc: "List vSwitches", paginated: false },
  { surface: "robot", name: "robot_list_failover", path: "/failover", desc: "List failover IPs", paginated: false },
  { surface: "robot", name: "robot_list_ssh_keys", path: "/key", desc: "List Robot SSH keys", paginated: false },
  { surface: "robot", name: "robot_list_rdns", path: "/rdns", desc: "List reverse DNS entries", paginated: false },
];

type ReadArgs = { id?: string; query?: Record<string, string | number | boolean>; verbose?: boolean };

function makeReadHandler(cfg: HetznerConfig, def: ReadDef) {
  return async (args: ReadArgs) => {
    try {
      if (def.sub && !args.id) throw new Error(`${def.name} needs an id`);
      const path = args.id ? `${def.path}/${encodeURIComponent(args.id)}${def.sub ?? ""}` : def.path;
      const query =
        def.paginated && (!args.id || def.sub) ? { per_page: 50, ...(args.query ?? {}) } : args.query;
      const result = await hetznerRequest(cfg, { surface: def.surface, path, query });
      return { content: resultBlocks(result, args.verbose ?? false) };
    } catch (err) {
      return {
        content: [{ type: "text" as const, text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
        isError: true,
      };
    }
  };
}

export function registerReadTools(server: McpServer, cfg: HetznerConfig): void {
  for (const def of READS) {
    server.registerTool(
      def.name,
      {
        annotations: readOnly,
        description: `${def.desc}. Read only.`,
        inputSchema: {
          id: z.string().optional().describe("Fetch one by id."),
          query: z
            .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
            .optional()
            .describe("Filters, e.g. name, label_selector."),
          verbose: z.boolean().optional().describe("Full payload."),
        },
      },
      makeReadHandler(cfg, def),
    );
  }
}
