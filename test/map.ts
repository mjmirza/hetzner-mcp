/** Offline tests for the infrastructure map: cost model, findings, projects, server security. */
import { request } from "node:http";
import { loadConfig } from "../src/config.js";
import { sampleGraph } from "../src/map/sample.js";
import { buildProject, type Pricing } from "../src/map/collect.js";
import { discoverProjects } from "../src/map/projects.js";
import { startMapServer, mapPortFromEnv, DEFAULT_MAP_PORT } from "../src/map/server.js";
import { summarize, toMermaid } from "../src/map/summary.js";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { openBrowser, openerFor } from "../src/map/cli.js";
import { CSP } from "../src/map/server.js";
import { readStored, saveStored, removeStored } from "../src/map/store.js";
import { connectProject, ActionError } from "../src/map/actions.js";
import { serverState, robotState, healthState, targetHealth, liveOf, liveLookup, rollup, type StatusSnapshot } from "../src/map/status.js";
import { collectStatuses } from "../src/map/live.js";
import { placeName, explainLocation, explainType, familyOf } from "../web/src/lib/glossary.js";
import { relationsByNode } from "../web/src/lib/relations.js";
import { buildProject, type Pricing } from "../src/map/collect.js";

let passed = 0;
let total = 0;
function assert(label: string, cond: boolean): void {
  total++;
  if (cond) passed++;
  process.stdout.write(`${cond ? "OK  " : "FAIL"} ${label}\n`);
}

const g = sampleGraph();
const byLabel = (l: string) => g.nodes.find((n) => n.label === l)!;
assert("sample is labelled sample", g.source === "sample" && g.caveats[0]!.startsWith("SAMPLE"));
assert("total equals sum of billable nodes", Math.abs(g.totals.monthly - g.nodes.reduce((s, n) => s + (n.monthly ?? 0), 0)) < 0.01);
assert("project totals add up to the grand total", Math.abs(g.totals.byProject.reduce((s, p) => s + p.monthly, 0) - g.totals.monthly) < 0.01);
assert("backups add 20% to a server (31.49 to 37.79)", byLabel("db-primary").monthly === 37.79);
assert("volume priced per GB (200 GB = 11.44)", byLabel("db-data").monthly === 11.44);
assert("attached volume sits inside its server", byLabel("db-data").parent === byLabel("db-primary").id);
assert("server in a network sits inside the network", g.nodes.find((n) => n.id === byLabel("web-1").parent)?.kind === "network");
assert("powered-off server flagged", byLabel("old-migration-box").flags.some((f) => f.kind === "waste" && f.text.includes("Powered off")));
assert("unattached volume flagged as waste with its full cost", byLabel("orphan-disk").flags[0]?.kind === "waste" && byLabel("orphan-disk").flags[0]?.monthly === 14.3);
assert("sample volume uses assignee and stays on its server", byLabel("db-data").details.attached === true && byLabel("uploads").parent === byLabel("web-1").id);

// Volume attachment: assignee is preferred, server is the fallback when assignee is absent.
{
  const prices: Pricing = { currency: "EUR", vatRate: "19", serverTypes: new Map(), lbTypes: new Map(), volumePerGb: 0.05, imagePerGb: null, backupPct: null, primaryIp: new Map(), floatingIp: new Map() };
  const servers = [{ id: 13, name: "db", status: "running", server_type: { name: "cpx11", cores: 2, memory: 2, disk: 40 }, location: { name: "fsn1" }, public_net: { firewalls: [] }, private_net: [] }];
  const blank = { servers, volumes: [], networks: [], firewalls: [], loadBalancers: [], floatingIps: [], primaryIps: [], snapshots: [], backups: [], certificates: [], placementGroups: [], storageBoxes: [] };
  const vol = (volumes: Record<string, unknown>[]) => buildProject({ name: "p", account: "A" }, { ...blank, volumes }, prices).nodes.find((n) => n.kind === "volume")!;
  const onServer = (n: { parent?: string }) => n.parent === "p:A/p/srv:13";
  const assigned = vol([{ id: 1, name: "by-assignee", size: 10, assignee: { id: 13, type: "server" }, status: "available", location: { name: "fsn1" } }]);
  assert("assignee attaches a volume when server is absent", onServer(assigned) && assigned.details.attached === true && assigned.flags.length === 0);
  const legacy = vol([{ id: 2, name: "by-server", size: 10, server: 13, status: "available", location: { name: "fsn1" } }]);
  assert("server id still attaches a volume when assignee is absent", onServer(legacy) && legacy.details.attached === true);
  const newer = vol([{ id: 3, name: "unassigned", size: 10, assignee: null, server: 13, status: "available", location: { name: "fsn1" } }]);
  assert("a null assignee means unattached even if server is still set", !onServer(newer) && newer.flags[0]?.code === "volume_unattached" && newer.details.attached === false);
  const oldEmpty = vol([{ id: 4, name: "old-empty", size: 10, server: null, status: "available", location: { name: "fsn1" } }]);
  assert("a null server with no assignee is unattached", !onServer(oldEmpty) && oldEmpty.flags[0]?.code === "volume_unattached");
  const other = vol([{ id: 5, name: "other", size: 10, assignee: { id: 9, type: "load_balancer" }, server: 13, status: "available", location: { name: "fsn1" } }]);
  assert("an assignee that is not a server is not treated as attached to one", !onServer(other) && other.flags[0]?.code === "volume_unattached");
  const ips = buildProject({ name: "p", account: "A" }, { ...blank, primaryIps: [
    { id: 1, ip: "203.0.113.9", type: "ipv4", assignee_type: "unassigned", assignee_id: null, location: { name: "fsn1" } },
    { id: 2, ip: "203.0.113.8", type: "ipv4", assignee_type: "server", assignee_id: null, location: { name: "fsn1" } },
  ] }, prices).nodes.filter((n) => n.kind === "primary_ip");
  assert("an unassigned primary IP is flagged for both assignee_type forms", ips.length === 2 && ips.every((n) => n.flags[0]?.code === "ip_unassigned" && n.parent !== "p:A/p/srv:13"));
}
assert("unassigned primary IP flagged", byLabel("203.0.113.153").flags.length === 1);
assert("snapshot of deleted server flagged", byLabel("pre-upgrade 2026-03").flags.length === 1);
assert("healthy protected server has no risk or waste", byLabel("web-2").flags.every((f) => f.kind === "info"));
assert("backup finding counts only the 20% surcharge", byLabel("db-primary").flags.find((f) => f.text.includes("backups"))?.monthly === 6.3);
assert("retiring server type flagged as risk with its date", byLabel("worker").flags.some((f) => f.kind === "risk" && /retired/.test(f.text)));
assert("server with no firewall flagged", byLabel("staging-app").flags.some((f) => f.kind === "risk" && /No Hetzner firewall/.test(f.text)));
assert("firewalled server not flagged as unprotected", !byLabel("web-1").flags.some((f) => /No Hetzner firewall/.test(f.text)));
assert("SSH open to the world flagged, HTTPS is not", byLabel("web-fw").flags.some((f) => f.kind === "risk" && f.text.includes("SSH (22)") && !f.text.includes("443")));
assert("port range 80-443 does not trip sensitive ports", byLabel("blog-fw").flags.length === 0);
assert("uploaded cert expiring in under 30 days flagged", byLabel("legacy-partner").flags.some((f) => f.kind === "risk"));
assert("expiring certificate names the load balancer that uses it", /terminates TLS on prod-lb/.test(byLabel("legacy-partner").flags.find((f) => f.kind === "risk")?.text ?? ""));
assert("managed cert with 70 days left not flagged", byLabel("acme.example").flags.length === 0);
const certEdges = g.edges.filter((e) => e.kind === "uses");
assert("each sample certificate secures the production load balancer once", certEdges.length === 2 && certEdges.every((e) => e.to === byLabel("prod-lb").id) && new Set(certEdges.map((e) => e.from)).size === 2);
const rel = relationsByNode(g);
assert("certificate card says which load balancer it secures", rel.get(byLabel("acme.example").id)?.some((r) => r.text === "Secures prod-lb"));
assert("load balancer card names the certificate", rel.get(byLabel("prod-lb").id)?.some((r) => r.text === "Uses certificate acme.example"));
assert("old snapshot flagged as waste", byLabel("db before 2025 migration").flags.some((f) => f.kind === "waste" && /days old/.test(f.text)));
assert("traffic near the allowance noted", byLabel("web-1").flags.some((f) => /outgoing traffic/i.test(f.text)));
assert("findings list risks before waste", g.totals.findings.findIndex((f) => f.kind === "waste") > g.totals.findings.findIndex((f) => f.kind === "risk"));
assert("waste findings sorted by money, largest first", g.totals.findings.filter((f) => f.kind === "waste")[0]!.monthly === 16.49);
assert("load balancer routes to both web servers", g.edges.filter((e) => e.kind === "routes").length === 2);
assert("robot server is not priced and says why", byLabel("ax52-archive").monthly === null && /Robot API/.test(byLabel("ax52-archive").costNote ?? ""));
assert("no flags array is shared between nodes", new Set(g.nodes.map((n) => n.flags)).size === g.nodes.length);

const text = summarize(g, "http://127.0.0.1:43390/");
assert("summary names the URL and the savings", text.includes("43390") && text.includes("Money you can save") && text.includes("Risks to fix"));
const mm = toMermaid(g);
assert("mermaid starts as a flowchart", mm.startsWith("flowchart LR"));
assert("mermaid strips quote and bracket characters from labels", !/\["[^"]*[\[\]{}<>][^"]*"\]/.test(mm));
assert("mermaid draws the certificate link", mm.includes("|uses|"));

// Certificate links follow used_by and the load balancer's HTTPS services, once each.
{
  const noPrices: Pricing = { currency: "EUR", vatRate: "19", serverTypes: new Map(), lbTypes: new Map(), volumePerGb: null, imagePerGb: null, backupPct: null, primaryIp: new Map(), floatingIp: new Map() };
  const blank = { servers: [], volumes: [], networks: [], firewalls: [], loadBalancers: [], floatingIps: [], primaryIps: [], snapshots: [], backups: [], certificates: [], placementGroups: [], storageBoxes: [] };
  const day = 86_400_000;
  const iso = (days: number) => new Date(Date.now() + days * day).toISOString();
  const balancer = (id: number, name: string, certificates: number[] = []) => ({
    id, name, load_balancer_type: { name: "lb11" }, location: { name: "fsn1" }, targets: [], public_net: {},
    services: certificates.length ? [{ protocol: "https", http: { certificates } }] : [],
  });
  const cert = (extra: Record<string, unknown> = {}) => ({ id: 7, name: "tls", type: "uploaded", domain_names: ["ex.test"], not_valid_after: iso(100), ...extra });
  const project = (loadBalancers: unknown[], certificates: unknown[]) => buildProject({ name: "p", account: "A" }, { ...blank, loadBalancers, certificates }, noPrices);
  const uses = (gph: { edges: Array<{ kind: string; to: string }> }) => gph.edges.filter((e) => e.kind === "uses");

  const viaUsed = project(
    [balancer(31, "edge")],
    [cert({ used_by: [{ id: 31, type: "load_balancer" }, { id: 31, type: "load_balancer" }, { id: 99, type: "load_balancer" }, { id: 31, type: "server" }, { id: "31", type: "load_balancer" }] })],
  );
  assert("used_by links the certificate once and ignores unknown, non-balancer and non-numeric entries", uses(viaUsed).length === 1 && uses(viaUsed)[0]!.to.endsWith("/lb:31"));

  const viaService = project([balancer(31, "edge", [7, 7])], [cert()]);
  assert("HTTPS service certificate ids link when used_by is absent", uses(viaService).length === 1);

  const both = project([balancer(31, "edge", [7])], [cert({ used_by: [{ id: 31, type: "load_balancer" }] })]);
  assert("used_by and the service list do not double the link", uses(both).length === 1);

  const two = project(
    [balancer(1, "edge-a"), balancer(2, "edge-b", [7])],
    [cert({ used_by: [{ id: 1, type: "load_balancer" }] })],
  );
  const twoCert = two.nodes.find((n) => n.kind === "certificate")!;
  assert("a certificate can secure more than one load balancer", uses(two).length === 2 && twoCert.details.load_balancers === "edge-a, edge-b");

  const soon = project([balancer(31, "edge")], [cert({ type: "uploaded", not_valid_after: iso(5), used_by: [{ id: 31, type: "load_balancer" }] })]);
  assert("an expiring certificate says which load balancer breaks", /terminates TLS on edge/.test(soon.nodes.find((n) => n.kind === "certificate")?.flags[0]?.text ?? ""));

  const managed = project([balancer(31, "edge")], [cert({ type: "managed", not_valid_after: iso(20), used_by: [{ id: 31, type: "load_balancer" }] })]);
  const managedCert = managed.nodes.find((n) => n.kind === "certificate")!;
  assert("a managed certificate outside the renewal window stays quiet but still links", managedCert.flags.length === 0 && uses(managed).length === 1);

  const alone = project([], [cert()]);
  assert("a certificate with no load balancer has no link", uses(alone).length === 0 && alone.nodes.find((n) => n.kind === "certificate")?.details.load_balancers === null);
}

// Projects from env, never duplicating a token and never leaking robot creds to extras.
const env = { HETZNER_CLOUD_TOKEN: "a", HETZNER_CLOUD_TOKEN_PROD: "b", HETZNER_CLOUD_TOKEN_DUP: "a", HETZNER_ACCOUNT_PROD: "Acme", HETZNER_ROBOT_USER: "u", HETZNER_ROBOT_PASSWORD: "p" };
const projects = discoverProjects(loadConfig(env), env);
assert("two distinct tokens become two projects", projects.length === 2);
assert("extra project gets its account label", projects.find((p) => p.name === "prod")?.account === "Acme");
assert("extra project does not inherit robot credentials", projects.find((p) => p.name === "prod")?.cfg.robotUser === undefined);
assert("default port is 43390", mapPortFromEnv({}) === DEFAULT_MAP_PORT && DEFAULT_MAP_PORT === 43390);
assert("port env below 1024 is ignored", mapPortFromEnv({ HETZNER_MCP_MAP_PORT: "80" }) === 43390);

// CSP: same-origin scripts only, no eval, no framing. (RENAME_OK: the old inline page and its test are gone.)
assert("CSP allows only same-origin scripts", CSP.includes("script-src 'self'") && !CSP.includes("unsafe-eval") && !/script-src[^;]*unsafe-inline/.test(CSP));
assert("CSP blocks framing and foreign connections", CSP.includes("frame-ancestors 'none'") && CSP.includes("connect-src 'self'"));

// Local project store: owner-only file, env tokens win, removal works.
const cfgHome = mkdtempSync(join(tmpdir(), "hzmap-"));
const senv = { XDG_CONFIG_HOME: cfgHome, HETZNER_CLOUD_TOKEN: "a" };
saveStored(senv, { name: "side", account: "Me", token: "t".repeat(64) });
saveStored(senv, { name: "dupe", account: "Me", token: "a" });
assert("store file is owner-only (0600)", (statSync(join(cfgHome, "hetzner-mcp", "projects.json")).mode & 0o777) === 0o600);
assert("store dir is owner-only (0700)", (statSync(join(cfgHome, "hetzner-mcp")).mode & 0o777) === 0o700);
const merged = discoverProjects(loadConfig(senv), senv, readStored(senv));
assert("saved project joins the map as a local project", merged.some((p) => p.name === "side" && p.source === "local"));
assert("a saved duplicate of an env token is ignored", !merged.some((p) => p.name === "dupe"));
assert("remove deletes only the named project", removeStored(senv, "Me", "side") && readStored(senv).length === 1);
const bad = async (body: Record<string, unknown>) =>
  connectProject({ base: loadConfig(senv), env: senv, demo: false }, body).then(() => 0, (e) => (e instanceof ActionError ? e.status : -1));
assert("connect rejects a malformed token before any network call", (await bad({ name: "x", token: "not a token" })) === 400);
assert("connect rejects a name with a slash", (await bad({ name: "a/b", token: "t".repeat(64) })) === 400);
const demoConnect = await connectProject({ base: loadConfig(senv), env: senv, demo: true }, { name: "x", token: "t".repeat(64) }).then(() => 0, (e) => e.status);
assert("connect is refused on sample data", demoConnect === 403);

// Server: loopback, host check, read-only, no token in output.
const handle = await startMapServer(loadConfig({}), { demo: true, port: 43390 + 7 });
const get = (path: string, host: string, method = "GET") =>
  new Promise<{ status: number; body: string; headers: Record<string, unknown> }>((resolve, reject) => {
    const r = request({ host: "127.0.0.1", port: handle.port, path, method, headers: { Host: host } }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
    });
    r.on("error", reject);
    r.end();
  });
const okHost = `127.0.0.1:${handle.port}`;
assert("server binds loopback only", handle.url.startsWith("http://127.0.0.1:"));
const home = await get("/", okHost);
assert("page served with the CSP (or a build hint)", home.status === 503 || String(home.headers["content-security-policy"]) === CSP);
assert("asset path traversal refused", (await get("/assets/../../package.json", okHost)).status === 404);
assert("foreign Host header rejected (DNS rebinding)", (await get("/", "evil.example")).status === 421);
assert("API POST without the page header refused", (await get("/api/apply", okHost, "POST")).status === 403);
assert("page POST refused", (await get("/", okHost, "POST")).status === 405);
const post = (path: string, headers: Record<string, string>, body: string) =>
  new Promise<number>((resolve, reject) => {
    const h = { Host: okHost, "X-Hzmap": handle.token, "Content-Type": "application/json", ...headers };
    const r = request({ host: "127.0.0.1", port: handle.port, path, method: "POST", headers: h }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    r.on("error", reject);
    r.end(body);
  });
assert("POST from a foreign Origin refused", (await post("/api/apply", { Origin: "http://evil.example" }, "{}")) === 403);
const createBody = JSON.stringify({ project: "p:Acme GmbH/production", kind: "server", params: {}, confirm: true });
assert("create on sample data refused", (await post("/api/apply", {}, createBody)) === 403);
assert("delete on sample data refused", (await post("/api/delete", {}, JSON.stringify({ nodeId: "p:Acme GmbH/production/srv:11", typed: "web-1" }))) === 403);
assert("oversized body refused", (await post("/api/plan", {}, JSON.stringify({ x: "y".repeat(20000) }))) === 413);
assert("non-JSON body refused", (await post("/api/plan", { "Content-Type": "text/plain" }, "hi")) === 415);
assert("graph refused without the page header (cross-origin quota burn)", (await get("/api/graph?refresh=1", okHost)).status === 403);
const api = await new Promise<{ status: number; body: string }>((resolve, reject) => {
  const r = request({ host: "127.0.0.1", port: handle.port, path: "/api/graph", headers: { Host: okHost, "X-Hzmap": handle.token } }, (res) => {
    let body = "";
    res.on("data", (c) => (body += c));
    res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
  });
  r.on("error", reject);
  r.end();
});
assert("graph endpoint returns the graph", api.status === 200 && JSON.parse(api.body).source === "sample");
assert("localhost Host also accepted", (await get("/healthz", `localhost:${handle.port}`)).status === 200);
const apiGet = (path: string) => new Promise<{ code: number; body: string }>((resolve, reject) => {
  const r = request({ host: "127.0.0.1", port: handle.port, path, headers: { Host: okHost, "X-Hzmap": handle.token } }, (res) => {
    let body = "";
    res.on("data", (c) => (body += c));
    res.on("end", () => resolve({ code: res.statusCode ?? 0, body }));
  });
  r.on("error", reject);
  r.end();
});
const status = await apiGet("/api/status");
const snapDemo = JSON.parse(status.body) as StatusSnapshot;
assert("demo /api/status returns sample statuses", status.code === 200 && snapDemo.entries["p:Acme GmbH/production/srv:12"]?.status === "migrating");
assert("demo /api/status carries load balancer health", snapDemo.entries["p:Acme GmbH/production/lb:31"]?.health?.unhealthy === 1);
assert("/api/status refused without the page header", (await get("/api/status", okHost)).status === 403);
assert("/api/status rejects an unknown workspace", (await apiGet("/api/status?workspace=nope")).code === 400);
const again = await startMapServer(loadConfig({}), { demo: true });
assert("second start reuses the running server", again.port === handle.port);
const withKey = (key: string) => new Promise<number>((resolve, reject) => {
  const r = request({ host: "127.0.0.1", port: handle.port, path: "/api/meta", headers: { Host: okHost, "X-Hzmap": key } }, (res) => {
    res.resume();
    res.on("end", () => resolve(res.statusCode ?? 0));
  });
  r.on("error", reject);
  r.end();
});
assert("the map URL carries the per-launch key in its fragment", /^[0-9a-f]{64}$/.test(handle.token) && handle.url.endsWith(`/#k=${handle.token}`));
assert("the old fixed header value 1 is refused", (await withKey("1")) === 403);
assert("a wrong key of the right length is refused", (await withKey("0".repeat(64))) === 403);
assert("the per-launch key is accepted", (await withKey(handle.token)) === 200);
await handle.close();

// Sample data never shows the names of the real workspace, accounts or projects.
{
  const denv: NodeJS.ProcessEnv = {
    XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), "hz-demo-")),
    HETZNER_CLOUD_TOKEN: "t".repeat(64),
    HETZNER_WORKSPACE_NAME: "SecretWorkspace",
    HETZNER_ACCOUNT_NAME: "SecretAccount",
    HETZNER_CLOUD_TOKEN_ZZ: "z".repeat(64),
  };
  saveStored(denv, { name: "secretproject", account: "SecretStored", workspace: "SecretWs2", token: "s".repeat(64) });
  const dh = await startMapServer(loadConfig(denv), { demo: true, env: denv, port: 43462 });
  const dget = (path: string) => new Promise<string>((resolve, reject) => {
    const r = request({ host: "127.0.0.1", port: dh.port, path, headers: { Host: `127.0.0.1:${dh.port}`, "X-Hzmap": dh.token } }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve(body));
    });
    r.on("error", reject);
    r.end();
  });
  const bodies = [await dget("/api/meta"), await dget("/api/workspaces"), await dget("/api/graph")];
  assert("demo meta, workspaces and graph carry no real names", bodies.every((b) => b.length > 20 && !/secret/i.test(b)));
  assert("demo meta lists the sample projects", (JSON.parse(bodies[0]!) as { projects: Array<{ name: string }> }).projects.some((p) => p.name === "production"));
  await dh.close();
}

// Every location and server type code on the map has a plain-language name.
for (const code of ["fsn1", "nbg1", "hel1", "ash", "hil", "sin"]) assert(`location ${code} has a place name`, placeName(code) !== null && explainLocation(code) !== null);
for (const t of ["cx23", "cpx22", "cax11", "ccx13"]) assert(`server type ${t} has a family`, familyOf(t) !== null);
assert("cpx is not mistaken for cx", familyOf("cpx22") === "x86 CPU, shared, regular");
assert("unknown location stays null", placeName("zzz9") === null);
for (const n of g.nodes.filter((x) => x.kind === "location")) assert(`sample location ${n.label} is named`, placeName(n.label) !== null);
const srv = g.nodes.find((x) => x.kind === "server" && typeof x.details.type === "string")!;
assert("server type explains itself in a sentence", /^\w+ is .+\.$/.test(explainType(srv) ?? ""));

// Live status: only what Hetzner returns, never a fresh-looking Live on missing or failed data.
for (const [s, want] of [["running", "live"], ["initializing", "changing"], ["starting", "changing"], ["stopping", "changing"], ["migrating", "changing"], ["rebuilding", "changing"], ["off", "off"], ["deleting", "interrupted"], ["unknown", "unknown"], ["weird", "unknown"]] as const) {
  assert(`server status ${s} maps to ${want}`, serverState(s) === want);
}
assert("absent server status is unknown, never live", serverState(undefined) === "unknown");
assert("robot ready is live, in process is changing, else unknown", robotState("ready") === "live" && robotState("in process") === "changing" && robotState(undefined) === "unknown");
assert("all healthy targets is live", healthState({ healthy: 2, unhealthy: 0, unknown: 0 }) === "live");
assert("one unhealthy target interrupts", healthState({ healthy: 3, unhealthy: 1, unknown: 0 }) === "interrupted");
assert("no targets or unknown checks is unknown", healthState({ healthy: 0, unhealthy: 0, unknown: 0 }) === "unknown" && healthState({ healthy: 1, unhealthy: 0, unknown: 1 }) === "unknown" && healthState(undefined) === "unknown");
const th = targetHealth([{ health_status: [{ status: "healthy" }, { status: "unhealthy" }] }, { type: "label_selector", targets: [{ health_status: [{ status: "unknown" }] }] }]);
assert("target health counts ports and label selector targets", th.healthy === 1 && th.unhealthy === 1 && th.unknown === 1);
assert("sample load balancer carries its target health", byLabel("prod-lb").health?.unhealthy === 1 && byLabel("prod-lb").health?.healthy === 1);
const lk = liveLookup(g.nodes, null, false);
assert("sample shows every state", ["live", "changing", "off", "interrupted"].every((st) => [...lk.views.values()].some((v) => v.state === st)));
assert("production roll-up counts the migrating server", lk.rollups.get("p:Acme GmbH/production")?.text === "3 of 4 live · 1 changing");
assert("staging roll-up counts off separately, not as interrupted", lk.rollups.get("p:Acme GmbH/staging")?.text === "1 of 2 live · 1 off" && lk.rollups.get("p:Acme GmbH/staging")?.tone === "live");
assert("all running reads Live", lk.rollups.get("p:Side projects/blog")?.text === "Live");
const noStatus = { ...byLabel("web-1"), status: undefined };
assert("server with no status shows Unknown", liveOf(noStatus, null, false)?.state === "unknown");
const failedView = liveOf(byLabel("web-1"), null, true)!;
assert("failed poll marks stale and keeps last known", failedView.state === "stale" && failedView.known === "live" && failedView.stale);
const staleRoll = rollup([failedView]);
assert("stale roll-up is labelled last known", staleRoll?.tone === "stale" && staleRoll.text === "Last known: Live");
const badRoll = rollup([liveOf(byLabel("web-1"), null, false)!, liveOf(noStatus, null, false)!]);
assert("unknown server counts as interrupted in the roll-up", badRoll?.text === "1 of 2 interrupted" && badRoll.tone === "interrupted");
const snap: StatusSnapshot = { checkedAt: new Date().toISOString(), entries: { [byLabel("web-1").id]: { status: "off" } }, failedProjects: [] };
assert("poll value overrides the graph", liveOf(byLabel("web-1"), snap, false)?.state === "off");
assert("a server missing from a fresh poll is unknown", liveOf(byLabel("db-primary"), snap, false)?.state === "unknown");
assert("a project that failed to poll is stale", liveOf(byLabel("web-1"), { ...snap, failedProjects: ["p:Acme GmbH/production"] }, false)?.state === "stale");
const ref = (name: string) => ({ name, account: "A", workspace: "w", source: "env" as const, cfg: loadConfig({}) });
const okRef = ref("ok");
const polledPaths = new Set<string>();
const polled = await collectStatuses(loadConfig({}), {}, {
  projects: [okRef, ref("broken")],
  list: async (cfg, path) => {
    polledPaths.add(path);
    if (cfg !== okRef.cfg) throw new Error("401 unauthorized");
    return path === "/servers" ? [{ id: 1, status: "running" }] : [{ id: 2, targets: [{ health_status: [{ status: "unhealthy" }] }] }];
  },
});
assert("status poll reads only servers and load balancers", [...polledPaths].sort().join() === "/load_balancers,/servers");
assert("status poll maps ids like the graph", polled.entries["p:A/ok/srv:1"]?.status === "running" && polled.entries["p:A/ok/lb:2"]?.health?.unhealthy === 1);
assert("a failing project is reported, not silently live", polled.failedProjects.includes("p:A/broken") && !polled.entries["p:A/broken/srv:1"]);

// The browser opener is an absolute path, and a missing one never crashes the map.
{
  const u = "http://127.0.0.1:1/#k=x";
  const mac = openerFor(u, "darwin", {}, () => true);
  const lin = openerFor(u, "linux", {}, () => true);
  const win = openerFor(u, "win32", { SystemRoot: "D:" + win32.sep + "Win" }, () => true);
  assert("openers are absolute paths, never looked up on PATH", mac?.cmd === "/usr/bin/open" && lin?.cmd === "/usr/bin/xdg-open" && win32.isAbsolute(win?.cmd ?? "") && win!.cmd.endsWith("cmd.exe"));
  assert("no xdg-open on Linux means no opener, not a PATH lookup", openerFor(u, "linux", {}, () => false) === undefined);
  let crashed = false;
  const onCrash = () => (crashed = true);
  process.once("uncaughtException", onCrash);
  openBrowser(u, { cmd: join(tmpdir(), "hz-no-such-opener"), args: [u] });
  await new Promise((r) => setTimeout(r, 300));
  process.off("uncaughtException", onCrash);
  assert("a missing opener does not crash the map", !crashed);
}

process.stdout.write(`\n${passed}/${total} map checks passed\n`);
if (passed !== total) process.exitCode = 1;
