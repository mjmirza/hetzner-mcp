/**
 * Cost guard. The single most important safety layer.
 * Reads are always free. Creating certain resources costs money. This module decides
 * whether an operation could incur a charge so the tool layer can require confirmation
 * and show a price first.
 */
import type { SurfaceName, HetznerConfig } from "./config.js";
import { hetznerRequest } from "./http.js";
import { oneLine } from "./text.js";

/** POST to these collection paths creates a resource that is billed by Hetzner. */
const BILLED_CREATE: Record<SurfaceName, RegExp[]> = {
  cloud: [
    /^\/servers\/?$/i,
    /^\/volumes\/?$/i,
    /^\/load_balancers\/?$/i,
    /^\/floating_ips\/?$/i,
    /^\/primary_ips\/?$/i,
  ],
  // Inference tokens share this host. Creating one can start usage billing or a subscription fee.
  storagebox: [/^\/storage_boxes\/?$/i, /^\/inference_tokens\/?$/i],
  robot: [/^\/order\//i],
};

/**
 * Resource actions that increase cost live under /{resource}/{id}/actions/. Creating a
 * snapshot image, upgrading a server type, enabling backups, and resizing a volume up all
 * raise the bill, so the guard requires confirm for them. attach_iso and request_console
 * are free but kept here as a cautious extra confirm.
 *
 * Hetzner Cloud uses enable_backup (singular). enable_backups is kept as a defensive
 * alternate so a pluralized caller still hits the guard.
 */
const BILLED_ACTIONS =
  /\/(actions)\/(create_image|change_type|enable_backups?|resize|attach_iso|request_console)\/?$/i;

/**
 * Free actions that still need an explicit confirm because they interrupt service or
 * rotate credentials. DELETE is always treated as destructive by callers.
 */
const DESTRUCTIVE_FREE_ACTIONS =
  /\/(actions)\/(poweroff|shutdown|reboot|reset|rebuild|reset_password|enable_rescue|disable_backup|detach|unassign|detach_from_network|disable_public_interface|remove_target|delete_service|delete_route|delete_subnet|import_zonefile|set_records|remove_records|change_primary_nameservers|rollback_snapshot|disable_snapshot_plan|reset_subaccount_password|change_home_directory|update_access_settings)\/?$/i;

/**
 * Robot calls that reset, cancel, reinstall or reroute a dedicated server or its addresses.
 * Robot has no /actions/ segment, so these match the whole path.
 */
const ROBOT_DESTRUCTIVE: Array<[RegExp, string]> = [
  [/^\/reset\/[^/]+$/, "hard-resets the dedicated server"],
  [/^\/server\/[^/]+\/cancellation$/, "cancels the dedicated server"],
  [/^\/server\/[^/]+\/reversal$/, "reverses the server order"],
  [/^\/boot\/[^/]+\/(linux|windows|vnc|plesk|cpanel)$/, "reinstalls the server on its next boot, which wipes its disks"],
  [/^\/failover\/[^/]+$/, "reroutes the failover IP to another server"],
  [/^\/(subnet|ip)\/[^/]+\/mac$/, "changes which MAC address the addresses are routed to"],
];

/** Storage Box actions that change what you pay. change_type moves the box to another plan. */
const BILLED_STORAGEBOX_ACTIONS = /\/storage_boxes\/[^/]+\/actions\/change_type$/i;

/** Plain-language reason for each destructive action, so the confirm prompt says what is at stake. */
const DESTRUCTIVE_REASON: Record<string, string> = {
  disable_backup: "deletes all existing automatic backups of this server",
  detach: "disconnects the volume from its server, which can break a running workload",
  unassign: "takes the IP address off its server, which cuts traffic to that address",
  rollback_snapshot: "overwrites the current Storage Box contents with the snapshot",
  import_zonefile: "replaces the DNS records of the zone",
  set_records: "replaces the records of this DNS record set",
  change_primary_nameservers: "changes where the zone is served from",
  update_access_settings: "can cut off SSH, Samba, WebDAV, or external access",
  disable_public_interface: "takes the server off the public internet",
  rebuild: "wipes the server disk and installs a fresh image",
};

// A path echoed in a guard message, bounded to one line so it cannot carry instructions.
const shown = (path: string) => oneLine(path, 120);

export interface CostDecision {
  billed: boolean;
  reason?: string;
}

export interface DestructiveDecision {
  destructive: boolean;
  reason?: string;
}

/**
 * Canonical form of a path for guard matching, so no spelling of a billed endpoint slips
 * past a regex. Strips query and hash, decodes percent-encoding, collapses repeated and
 * trailing slashes, adds the leading slash, and lowercases.
 */
export function normalizeCostPath(path: string): string {
  let clean = String(path ?? "").split("?")[0].split("#")[0].trim();
  for (let i = 0; i < 3; i++) {
    try {
      const next = decodeURIComponent(clean);
      if (next === clean) break;
      clean = next.split("?")[0].split("#")[0];
    } catch {
      break;
    }
  }
  // Resolve "." and ".." segments the way the URL parser will before the request is sent,
  // so the guard classifies the same path Hetzner receives.
  const out: string[] = [];
  for (const seg of clean.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  return ("/" + out.join("/")).toLowerCase();
}

export function classifyCost(surface: SurfaceName, method: string, path: string): CostDecision {
  const m = method.toUpperCase();
  if (m !== "POST" && m !== "PUT") return { billed: false };
  const cleanPath = normalizeCostPath(path);
  for (const re of BILLED_CREATE[surface] ?? []) {
    if (!re.test(cleanPath)) continue;
    const kind = cleanPath === "/inference_tokens" ? "inference token" : `${surface} resource`;
    return { billed: true, reason: `${m} ${shown(path)} creates a billed ${kind}` };
  }
  if (surface === "storagebox" && BILLED_STORAGEBOX_ACTIONS.test(cleanPath)) {
    return { billed: true, reason: `${m} ${shown(path)} changes the Storage Box plan and its price` };
  }
  if (surface === "cloud" && BILLED_ACTIONS.test(cleanPath)) {
    return { billed: true, reason: `${m} ${shown(path)} is an action that can increase your bill` };
  }
  return { billed: false };
}

/**
 * True for DELETE and for free Cloud actions that can take a machine down or rotate
 * root credentials. Billed actions are handled separately by classifyCost.
 */
export function classifyDestructive(method: string, path: string, body?: unknown): DestructiveDecision {
  const m = method.toUpperCase();
  const cleanPath = normalizeCostPath(path);
  if (m === "DELETE") {
    return { destructive: true, reason: `${m} ${shown(path)} permanently deletes a resource and can cause data loss` };
  }
  if (m === "POST" || m === "PUT") {
    const hit = ROBOT_DESTRUCTIVE.find(([re]) => re.test(cleanPath));
    if (hit) return { destructive: true, reason: `${m} ${shown(path)} ${hit[1]}` };
  }
  if (m === "POST" && DESTRUCTIVE_FREE_ACTIONS.test(cleanPath)) {
    const action = cleanPath.split("/").pop() ?? "";
    return {
      destructive: true,
      reason: `${m} ${shown(path)} ${DESTRUCTIVE_REASON[action] ?? "can interrupt service, lose data, or rotate credentials"}`,
    };
  }
  // Turning delete or rebuild protection off removes a safety net. Turning it on is harmless.
  if (m === "POST" && /\/actions\/change_protection$/.test(cleanPath)) {
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    if (Object.values(b).some((v) => v === false)) {
      return { destructive: true, reason: `${m} ${shown(path)} turns protection off, so the resource can then be deleted or rebuilt` };
    }
  }
  // Updating a DNS record set replaces its records.
  if (m === "PUT" && /^\/zones\/[^/]+\/rrsets\//.test(cleanPath)) {
    return { destructive: true, reason: `${m} ${shown(path)} replaces the records of this DNS record set` };
  }
  return { destructive: false };
}

/**
 * Best-effort live price note for a cloud server create, read from the free pricing endpoint.
 * Never throws. Returns a human-readable string or undefined if it cannot be determined.
 */
export async function cloudServerPriceNote(
  cfg: HetznerConfig,
  serverType: string | undefined,
): Promise<string | undefined> {
  if (!serverType) return undefined;
  try {
    const pricing = (await hetznerRequest(cfg, { surface: "cloud", path: "/pricing" })) as {
      pricing?: { server_types?: Array<{ name?: string; prices?: Array<{ location?: string; price_hourly?: { gross?: string }; price_monthly?: { gross?: string } }> }> };
    };
    const types = pricing.pricing?.server_types ?? [];
    const match = types.find((t) => t.name?.toLowerCase() === serverType.toLowerCase());
    const p = match?.prices?.[0];
    if (!p) return undefined;
    const hourly = p.price_hourly?.gross;
    const monthly = p.price_monthly?.gross;
    return `Estimated price for ${serverType}: about ${hourly ?? "?"} EUR per hour, ${monthly ?? "?"} EUR per month (gross, ${p.location ?? "first location"}).`;
  } catch {
    return undefined;
  }
}

interface TokenFee {
  gross?: string;
}

interface InferenceTokenTypeView {
  name?: string;
  kind?: string;
  prices?: { hourly?: TokenFee; monthly?: TokenFee } | null;
}

const UNRESOLVED_TOKEN_PRICE =
  "The price could not be resolved. A usage_based token has no fee of its own and usage is billed per model. A subscription token is billed at the fee on its type.";

function tokenTypeBillingNote(t: InferenceTokenTypeView): string {
  const name = oneLine(typeof t.name === "string" && t.name ? t.name : "this type", 80);
  if (t.kind === "usage_based") {
    return `Token type ${name} is usage_based. It has no fee of its own. Usage is billed per model.`;
  }
  if (t.kind === "subscription") {
    const hourly = t.prices?.hourly?.gross;
    const monthly = t.prices?.monthly?.gross;
    if (typeof hourly === "string" && hourly && typeof monthly === "string" && monthly) {
      return `Token type ${name} is subscription. Listed fee ${hourly} per hour and ${monthly} per month (gross, account currency).`;
    }
    return `Token type ${name} is subscription. It has a fee of its own, but no price is listed in the account currency.`;
  }
  return UNRESOLVED_TOKEN_PRICE;
}

async function fetchTokenType(cfg: HetznerConfig, idOrName: string): Promise<InferenceTokenTypeView | undefined> {
  if (/^[0-9]+$/.test(idOrName)) {
    try {
      const one = (await hetznerRequest(cfg, {
        surface: "storagebox",
        path: `/inference_token_types/${encodeURIComponent(idOrName)}`,
      })) as { inference_token_type?: InferenceTokenTypeView };
      if (one?.inference_token_type && typeof one.inference_token_type === "object") return one.inference_token_type;
    } catch {
      // A numeric value can also be a name. Fall through to the name filter.
    }
  }
  const list = (await hetznerRequest(cfg, {
    surface: "storagebox",
    path: "/inference_token_types",
    query: { name: idOrName, per_page: 50 },
  })) as { inference_token_types?: InferenceTokenTypeView[] };
  const rows = Array.isArray(list?.inference_token_types) ? list.inference_token_types : [];
  return rows.find((row) => row?.name === idOrName);
}

/**
 * Confirm note for POST /inference_tokens. Reads the token type and says how that kind is
 * billed. A usage_based type has no fee of its own, so this does not quote its zero prices
 * as the cost. When the type or its fee cannot be read, the note says so and invents nothing.
 */
export async function inferenceTokenPriceNote(cfg: HetznerConfig, tokenType: string | undefined): Promise<string> {
  if (!tokenType) return UNRESOLVED_TOKEN_PRICE;
  try {
    const found = await fetchTokenType(cfg, tokenType);
    if (!found) return UNRESOLVED_TOKEN_PRICE;
    return tokenTypeBillingNote(found);
  } catch {
    return UNRESOLVED_TOKEN_PRICE;
  }
}
