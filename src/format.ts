/**
 * Token-efficiency layer. Hetzner responses can be large. By default we return a compact
 * projection of list responses and cap the total size, so the MCP stays cheap on context.
 * Callers can pass verbose to get the full payload when they actually need it.
 */

import { DATA_FENCE, oneLine } from "./text.js";

const MAX_CHARS = 24000;
// Free text people type into Hetzner. Kept as JSON, but flattened to one bounded line.
const TEXT_FIELDS = new Set(["name", "description", "server_name"]);

/**
 * Fields worth keeping in a compact list view across Cloud, Storage Box, and Robot.
 * Addresses, sizes, and names that Hetzner nests (public_net, home_location) are copied
 * in projectItem. Everything else stays behind verbose:true.
 */
const COMPACT_FIELDS = [
  "id",
  "name",
  "description",
  "status",
  "type",
  "server_type",
  "load_balancer_type",
  "storage_box_type",
  "location",
  "datacenter",
  "ip",
  "ipv4",
  "ipv6",
  "ip_range",
  "size",
  "image_size",
  "disk_size",
  "format",
  "server",
  "assignee_id",
  "assignee_type",
  "created_from",
  "created",
  "command",
  "progress",
  "labels",
  "product",
  "server_ip",
  "server_name",
  "server_number",
  "dc",
  "cancelled",
  "paid_until",
  "is_automatic",
  "username",
  "home_directory",
  "access_settings",
];

function projectItem(item: unknown): unknown {
  if (!item || typeof item !== "object") return item;
  const obj = item as Record<string, unknown>;
  const keys = Object.keys(obj);
  // Robot wraps each item in a single key, for example { server: {...} }. Unwrap it.
  const inner =
    keys.length === 1 && obj[keys[0]] && typeof obj[keys[0]] === "object"
      ? (obj[keys[0]] as Record<string, unknown>)
      : obj;
  const picked: Record<string, unknown> = {};
  for (const f of COMPACT_FIELDS) {
    if (!(f in inner)) continue;
    const v = flatten(inner[f], f);
    if (v !== undefined) picked[f] = v;
  }
  // Servers and load balancers store the address under public_net, not as ipv4/ipv6.
  const net = inner.public_net;
  if (net && typeof net === "object" && !Array.isArray(net)) {
    const n = net as Record<string, unknown>;
    if (picked.ipv4 === undefined) {
      const ip = addressOf(n.ipv4);
      if (ip) picked.ipv4 = ip;
    }
    if (picked.ipv6 === undefined) {
      const ip = addressOf(n.ipv6);
      if (ip) picked.ipv6 = ip;
    }
  }
  // Floating IPs use home_location. Keep the location name, not the city and country.
  if (picked.location === undefined && "home_location" in inner) {
    const home = flatten(inner.home_location, "location");
    if (home !== undefined) picked.location = home;
  }
  // A Storage Box snapshot keeps its size under stats. size_filesystem stays behind verbose.
  if ("is_automatic" in inner && inner.stats && typeof inner.stats === "object" && !Array.isArray(inner.stats)) {
    const size = (inner.stats as Record<string, unknown>).size;
    if (typeof size === "number") picked.stats = { size };
  }
  return Object.keys(picked).length > 0 ? picked : inner;
}

/** The ip string on a public_net address object, or nothing when it is missing or null. */
function addressOf(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const ip = (value as Record<string, unknown>).ip;
  return typeof ip === "string" && ip !== "" ? ip : undefined;
}

// Size fields a model needs to answer capacity questions without asking for verbose.
const KEEP_NESTED: Record<string, string[]> = {
  server_type: ["name", "cores", "memory", "disk", "architecture", "cpu_type"],
  load_balancer_type: ["name", "max_connections", "max_targets"],
  storage_box_type: ["name", "size"],
};

// A nested object such as server_type carries its full price table. In the compact view it
// collapses to its name, ip, or id, or to the few size fields above. Empty values go.
function flatten(v: unknown, key = ""): unknown {
  if (v === null || v === undefined || v === "") return undefined;
  if (Array.isArray(v)) return v.length ? v : undefined;
  if (typeof v !== "object") return v;
  const o = v as Record<string, unknown>;
  if (Object.keys(o).length === 0) return undefined;
  const keep = KEEP_NESTED[key];
  if (keep && typeof o.name === "string") return Object.fromEntries(keep.filter((k) => o[k] !== undefined && o[k] !== null).map((k) => [k, o[k]]));
  for (const k of ["name", "ip", "id"]) if (typeof o[k] === "string" || typeof o[k] === "number") return o[k];
  return o;
}

function compact(value: unknown): unknown {
  if (Array.isArray(value)) {
    return {
      count: value.length,
      items: value.map(projectItem),
      hint: "verbose:true for all fields",
    };
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const arrayKey = Object.keys(obj).find((k) => k !== "error" && Array.isArray(obj[k]));
    if (arrayKey) {
      const arr = obj[arrayKey] as unknown[];
      const pagination = (obj.meta as { pagination?: { next_page?: number | null } } | undefined)
        ?.pagination;
      const result: Record<string, unknown> = {
        collection: arrayKey,
        count: arr.length,
        items: arr.map(projectItem),
        hint: "verbose:true for all fields",
      };
      if (pagination?.next_page) result.next_page = pagination.next_page;
      return result;
    }
  }
  return value;
}

function clean(v: unknown, key = ""): unknown {
  if (typeof v === "string") return TEXT_FIELDS.has(key) ? oneLine(v, 200) : v;
  if (Array.isArray(v)) return v.map((x) => clean(x, key === "labels" ? "" : key));
  if (!v || typeof v !== "object") return v;
  const o = v as Record<string, unknown>;
  if (key === "labels") return Object.fromEntries(Object.entries(o).map(([k, x]) => [oneLine(k, 200), typeof x === "string" ? oneLine(x, 200) : x]));
  return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, clean(x, k)]));
}

/** The fence line for a result that carries names, or nothing, to keep plain results small. */
function dataNote(text: string): string | undefined {
  return /"(name|labels|description|server_name)":/.test(text) ? DATA_FENCE : undefined;
}

/** Render a value as text for a tool result, compacting and capping unless verbose. */
/** Cuts text to the shared tool-result cap, saying how to get the rest. */
export function capText(text: string, hint: string): string {
  return text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS)}\n... [truncated at ${MAX_CHARS} characters. ${hint}]` : text;
}

export function formatResult(value: unknown, verbose: boolean): string {
  const shaped = clean(verbose ? value : compact(value));
  let text = typeof shaped === "string" ? shaped : JSON.stringify(shaped);
  if (text.length > MAX_CHARS) {
    text =
      text.slice(0, MAX_CHARS) +
      `\n... [truncated at ${MAX_CHARS} characters. Narrow with an id or query, fetch one page, and use verbose only when needed.]`;
  }
  return text;
}

/** Content blocks for a tool result: the JSON, then the data fence when names are present. */
export function resultBlocks(value: unknown, verbose: boolean): Array<{ type: "text"; text: string }> {
  const text = formatResult(value, verbose);
  const note = dataNote(text);
  return note ? [{ type: "text", text }, { type: "text", text: note }] : [{ type: "text", text }];
}
