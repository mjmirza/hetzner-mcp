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
 * Fields worth keeping in a compact list view across Cloud, Storage Box, Inference, and Robot.
 * Addresses, sizes, and names that Hetzner nests (public_net, home_location) are copied
 * in projectItem. Inference models, token types, and tokens add their own fields there.
 * Everything else stays behind verbose:true.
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
  // Inference objects. Prices stay, because that is what the list is for. Icons and the
  // nested token-type record do not. verbose:true still returns those.
  if (isInferenceModel(inner)) projectInferenceModel(picked, inner);
  else if (isInferenceTokenType(inner)) projectInferenceTokenType(picked, inner);
  else if (isInferenceToken(inner)) projectInferenceToken(picked, inner);
  return Object.keys(picked).length > 0 ? picked : inner;
}

function isInferenceModel(inner: Record<string, unknown>): boolean {
  const prices = inner.prices;
  if (!prices || typeof prices !== "object" || Array.isArray(prices)) return false;
  const p = prices as Record<string, unknown>;
  return ("unbatched" in p || "batched" in p) && !("hourly" in p);
}

function isInferenceTokenType(inner: Record<string, unknown>): boolean {
  return (inner.kind === "usage_based" || inner.kind === "subscription") && typeof inner.available === "boolean";
}

function isInferenceToken(inner: Record<string, unknown>): boolean {
  const t = inner.inference_token_type;
  return !!t && typeof t === "object" && !Array.isArray(t);
}

function copyPlain(picked: Record<string, unknown>, inner: Record<string, unknown>, key: string): void {
  const v = inner[key];
  if (v === null || v === undefined || v === "") return;
  if (Array.isArray(v)) {
    if (v.length) picked[key] = v;
    return;
  }
  if (typeof v === "object") return;
  picked[key] = v;
}

/** net and gross strings. Null units are omitted so a model with no batched price stays short. */
function pricePair(v: unknown): { net: string; gross: string } | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  if (typeof o.net !== "string" || o.net === "" || typeof o.gross !== "string" || o.gross === "") return undefined;
  return { net: o.net, gross: o.gross };
}

function pricedUnits(v: unknown, keys: string[]): Record<string, { net: string; gross: string }> | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  const out: Record<string, { net: string; gross: string }> = {};
  for (const k of keys) {
    const pair = pricePair(o[k]);
    if (pair) out[k] = pair;
  }
  return Object.keys(out).length ? out : undefined;
}

function projectInferenceModel(picked: Record<string, unknown>, inner: Record<string, unknown>): void {
  for (const key of ["category", "quantization", "parameter_size", "context_size", "tasks"]) copyPlain(picked, inner, key);
  const prices = inner.prices as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const unbatched = pricedUnits(prices.unbatched, ["input", "cached", "output", "hours"]);
  const batched = pricedUnits(prices.batched, ["input", "cached", "output", "hours"]);
  if (unbatched) out.unbatched = unbatched;
  if (batched) out.batched = batched;
  if (Object.keys(out).length) picked.prices = out;
}

function projectInferenceTokenType(picked: Record<string, unknown>, inner: Record<string, unknown>): void {
  picked.kind = inner.kind;
  picked.available = inner.available;
  const fees = pricedUnits(inner.prices, ["hourly", "monthly"]);
  if (fees) picked.prices = fees;
}

function projectInferenceToken(picked: Record<string, unknown>, inner: Record<string, unknown>): void {
  const t = inner.inference_token_type as Record<string, unknown>;
  const slim: Record<string, unknown> = {};
  if (typeof t.name === "string" && t.name) slim.name = t.name;
  if (t.kind === "usage_based" || t.kind === "subscription") slim.kind = t.kind;
  if (Object.keys(slim).length) picked.inference_token_type = slim;
  copyPlain(picked, inner, "key_prefix");
  const cap = pricePair(inner.cost_cap) ?? netOnly(inner.cost_cap);
  if (cap) picked.cost_cap = cap;
  const usage = pricePair(inner.usage);
  if (usage) picked.usage = usage;
}

/** cost_cap has net only. usage has net and gross, so pricePair covers it. */
function netOnly(v: unknown): { net: string } | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const net = (v as Record<string, unknown>).net;
  return typeof net === "string" && net !== "" ? { net } : undefined;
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
