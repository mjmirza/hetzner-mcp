/**
 * Compact list projection. Hetzner nests the fields a list is actually for
 * (a server address lives under public_net, a snapshot's name is its description).
 * The compact view has to keep those, and nothing else from the surrounding object.
 */
import { formatResult, resultBlocks } from "../src/format.js";
import { DATA_FENCE } from "../src/text.js";

let passed = 0;
let total = 0;
function assert(label: string, cond: boolean, detail = ""): void {
  total++;
  if (cond) passed++;
  process.stdout.write(`${cond ? "OK  " : "FAIL"} ${label}${detail && !cond ? ` — ${detail}` : ""}\n`);
}

function compact(value: unknown): { items: Array<Record<string, unknown>>; next_page?: number; collection?: string } {
  return JSON.parse(formatResult(value, false));
}

const keys = (o: object) => Object.keys(o).sort().join(",");

// A Cloud server keeps its public addresses and its size, and drops the price table,
// firewall list, and reverse-DNS records that sit beside the address.
{
  const out = compact({
    servers: [
      {
        id: 1,
        name: "web",
        status: "running",
        server_type: {
          name: "cx23",
          cores: 2,
          memory: 4,
          disk: 40,
          architecture: "x86",
          cpu_type: "shared",
          prices: [{ location: "fsn1", price_monthly: { gross: "5.49" } }],
        },
        location: { id: 1, name: "fsn1", city: "Falkenstein", country: "DE" },
        public_net: {
          ipv4: { ip: "203.0.113.9", blocked: false, dns_ptr: "web.example" },
          ipv6: { ip: "2001:db8::9", blocked: false, dns_ptr: [] },
          floating_ips: [4],
          firewalls: [{ id: 41, status: "applied" }],
        },
        private_net: [{ network: 1, ip: "10.0.0.2" }],
        labels: { env: "prod" },
        included_traffic: 21990232555520,
        outgoing_traffic: 0,
      },
    ],
    meta: { pagination: { page: 1, next_page: 2 } },
  });
  const s = out.items[0]!;
  assert("server list keeps public ipv4 and ipv6", s.ipv4 === "203.0.113.9" && s.ipv6 === "2001:db8::9");
  assert("server list keeps the type size fields", JSON.stringify(s.server_type) === '{"name":"cx23","cores":2,"memory":4,"disk":40,"architecture":"x86","cpu_type":"shared"}');
  assert("server list collapses location to its name", s.location === "fsn1");
  assert(
    "server list does not keep prices, dns, firewalls, or traffic",
    !JSON.stringify(s).includes("price_monthly") && !JSON.stringify(s).includes("dns_ptr") && !JSON.stringify(s).includes("firewall") && !JSON.stringify(s).includes("included_traffic"),
  );
  assert("server list keys stay the compact set", keys(s) === "id,ipv4,ipv6,labels,location,name,server_type,status");
  assert("pagination still reports the next page", out.next_page === 2 && out.collection === "servers");
}

// An IPv6-only server has a null IPv4. The compact item must not invent an address.
{
  const s = compact({
    servers: [{ id: 2, name: "v6", status: "running", public_net: { ipv4: null, ipv6: { ip: "2001:db8::1" } } }],
  }).items[0]!;
  assert("ipv6-only server omits ipv4", s.ipv6 === "2001:db8::1" && !("ipv4" in s));
  assert("empty public address is omitted", !("ipv4" in compact({ servers: [{ id: 3, name: "none", public_net: { ipv4: { ip: "" }, ipv6: null } }] }).items[0]!));
}

// Load balancer addresses use the same public_net shape.
{
  const lb = compact({
    load_balancers: [
      {
        id: 31,
        name: "edge",
        load_balancer_type: { name: "lb11", max_connections: 10000, max_targets: 25, prices: [{ price_monthly: { gross: "5.39" } }] },
        location: { name: "fsn1", city: "Falkenstein" },
        public_net: { enabled: true, ipv4: { ip: "203.0.113.10", dns_ptr: "edge.example" }, ipv6: { ip: "2001:db8::10" } },
        targets: [{ type: "server", server: { id: 1 }, use_private_ip: false }],
        algorithm: { type: "round_robin" },
        services: [{ protocol: "http", listen_port: 80 }],
      },
    ],
  }).items[0]!;
  assert("load balancer keeps its public addresses", lb.ipv4 === "203.0.113.10" && lb.ipv6 === "2001:db8::10");
  assert("load balancer type keeps capacity, not price", JSON.stringify(lb.load_balancer_type) === '{"name":"lb11","max_connections":10000,"max_targets":25}');
  assert("load balancer drops targets, services, and dns", !JSON.stringify(lb).includes("round_robin") && !JSON.stringify(lb).includes("listen_port") && !JSON.stringify(lb).includes("dns_ptr"));
}

// Volumes, networks, images, floating IPs, and primary IPs each lose the one field that identifies them.
{
  const volumes = compact({
    volumes: [
      { id: 7, name: "data", size: 50, format: "ext4", server: 12, location: { name: "nbg1", city: "Nuremberg" }, status: "available", linux_device: "/dev/sdb", protection: { delete: false } },
      { id: 8, name: "spare", size: 10, server: null, format: null, location: { name: "fsn1" }, status: "available" },
    ],
  }).items;
  assert("attached volume keeps size, format, and server", volumes[0]!.size === 50 && volumes[0]!.format === "ext4" && volumes[0]!.server === 12 && volumes[0]!.location === "nbg1");
  assert("unattached volume omits a null server", volumes[1]!.size === 10 && !("server" in volumes[1]!) && !("format" in volumes[1]!));
  assert("volume drops the device path and protection", !JSON.stringify(volumes[0]).includes("linux_device") && !JSON.stringify(volumes[0]).includes("delete"));

  const net = compact({
    networks: [{ id: 1, name: "priv", ip_range: "10.0.0.0/16", subnets: [{ ip_range: "10.0.1.0/24", network_zone: "eu-central" }], servers: [1, 2], labels: {} }],
  }).items[0]!;
  assert("network keeps its IP range", net.ip_range === "10.0.0.0/16" && !JSON.stringify(net).includes("eu-central") && !("labels" in net));

  const long = "x".repeat(250);
  const img = compact({
    images: [
      {
        id: 9,
        name: null,
        description: `db\nbackup ${long}`,
        type: "snapshot",
        image_size: 4.5,
        disk_size: 40,
        status: "available",
        created_from: { id: 4, name: "db-primary" },
        protection: { delete: true },
        labels: {},
      },
    ],
  }).items[0]!;
  assert("snapshot keeps description, size, and source server", img.description === `db backup ${"x".repeat(189)}…` && img.image_size === 4.5 && img.disk_size === 40 && img.created_from === "db-primary");
  assert("snapshot with a null name omits name", !("name" in img) && !JSON.stringify(img).includes("protection"));
  assert("created_from falls back to the id when the source has no name", compact({ images: [{ id: 10, type: "snapshot", created_from: { id: 4, name: null } }] }).items[0]!.created_from === 4);

  const fip = compact({
    floating_ips: [{ id: 4, ip: "203.0.113.50", type: "ipv4", server: 12, description: "ingress", home_location: { name: "hel1", description: "Helsinki DC", city: "Helsinki", country: "FI" }, blocked: false }],
  }).items[0]!;
  assert("floating IP keeps its address, server, and home location", fip.ip === "203.0.113.50" && fip.server === 12 && fip.location === "hel1" && fip.description === "ingress");
  assert("floating IP home location does not leak city or its own description", !JSON.stringify(fip).includes("Helsinki") && !JSON.stringify(fip).includes("blocked"));

  const pip = compact({
    primary_ips: [{ id: 5, ip: "203.0.113.60", name: "web-v4", type: "ipv4", assignee_id: 12, assignee_type: "server", auto_delete: true, location: { name: "fsn1" } }],
  }).items[0]!;
  assert("primary IP keeps assignee", pip.assignee_id === 12 && pip.assignee_type === "server" && pip.location === "fsn1");
}

// Storage box plans and Robot rows, plus an action list that would otherwise be only ids.
{
  const box = compact({
    storage_boxes: [
      {
        id: 2,
        name: "backups",
        status: "active",
        location: { name: "fsn1", city: "Falkenstein" },
        storage_box_type: { name: "bx11", size: 1_099_511_627_776, description: "1 TB", prices: [{ location: "fsn1", price_monthly: { gross: "3.81" } }] },
      },
    ],
  }).items[0]!;
  assert("storage box type keeps name and size, not price", JSON.stringify(box.storage_box_type) === '{"name":"bx11","size":1099511627776}');
  assert("storage box location collapses to its name", box.location === "fsn1");

  const action = compact({
    actions: [{ id: 99, command: "create_server", status: "running", progress: 0, started: "2026-01-01T00:00:00+00:00", resources: [{ id: 1, type: "server" }] }],
  }).items[0]!;
  assert("action keeps command and a zero progress", action.command === "create_server" && action.progress === 0 && action.status === "running");
  assert("action drops resources and timestamps", keys(action) === "command,id,progress,status");

  const robot = compact([{ server: { server_ip: "198.51.100.10", server_name: "dedi", server_number: 321, dc: "FSN1-DC14", product: "AX41", cancelled: false, paid_until: "2026-12-01", subnet: [{ ip: "198.51.100.0", mask: "255.255.255.0" }] } }]).items[0]!;
  assert("robot row is unwrapped and keeps the dedicated server identity", robot.server_ip === "198.51.100.10" && robot.server_number === 321 && robot.cancelled === false && robot.product === "AX41");
  assert("robot row drops the subnet table", !JSON.stringify(robot).includes("255.255.255"));
}

// Inference lists keep the fields you pick a model or a token with, and drop the icon
// and the nested token-type record. Prices use the shape from the Inference spec.
{
  const model = compact({
    inference_models: [
      {
        id: 7,
        name: "org/example-27b",
        description: "Example 27B",
        category: "public",
        quantization: "BF16",
        parameter_size: "27B",
        context_size: 32768,
        tasks: ["chat", "code"],
        icon: "PHN2Zy8+" + "x".repeat(400),
        deprecation: null,
        prices: {
          unbatched: {
            input: { net: "1.0000", gross: "1.1900" },
            cached: null,
            output: { net: "2.0000", gross: "2.3800" },
            hours: null,
          },
          batched: { input: null, cached: null, output: null, hours: null },
        },
      },
    ],
  }).items[0]!;
  assert("inference model keeps name, category, and size", model.name === "org/example-27b" && model.category === "public" && model.parameter_size === "27B" && model.context_size === 32768);
  assert(
    "inference model keeps the priced units and drops null ones",
    JSON.stringify(model.prices) === '{"unbatched":{"input":{"net":"1.0000","gross":"1.1900"},"output":{"net":"2.0000","gross":"2.3800"}}}',
  );
  assert("inference model drops the icon and deprecation", !JSON.stringify(model).includes("PHN2Zy") && !("deprecation" in model) && !("icon" in model));
  assert(
    "inference model keys stay the compact set",
    keys(model) === "category,context_size,description,id,name,parameter_size,prices,quantization,tasks",
  );

  const tokenType = compact({
    inference_token_types: [
      {
        id: 2,
        name: "sub",
        kind: "subscription",
        description: "Subscription",
        available: false,
        deprecation: { announced: "2026-01-01T00:00:00Z", unavailable_after: "2026-06-01T00:00:00Z" },
        prices: {
          hourly: { net: "1.0000", gross: "1.1900" },
          monthly: { net: "1.0000", gross: "1.1900" },
        },
      },
    ],
  }).items[0]!;
  assert("inference token type keeps kind, available false, and fees", tokenType.kind === "subscription" && tokenType.available === false && JSON.stringify(tokenType.prices) === '{"hourly":{"net":"1.0000","gross":"1.1900"},"monthly":{"net":"1.0000","gross":"1.1900"}}');
  assert("inference token type drops deprecation", !JSON.stringify(tokenType).includes("unavailable_after"));

  const token = compact({
    inference_tokens: [
      {
        id: 658676205486081,
        name: "prod-chatbot",
        labels: { env: "production" },
        inference_token_type: {
          id: 1,
          name: "usgb",
          kind: "usage_based",
          description: "Usage-based",
          available: true,
          deprecation: null,
          prices: { hourly: { net: "0.0000", gross: "0.0000" }, monthly: { net: "0.0000", gross: "0.0000" } },
        },
        key_prefix: "hit_a1b2c3d4",
        cost_cap: { net: "100.00" },
        usage: { net: "0.0000", gross: "0.0000" },
        created: "2026-09-14T08:12:33Z",
      },
    ],
  }).items[0]!;
  assert(
    "inference token keeps name, type, and created",
    token.name === "prod-chatbot" && JSON.stringify(token.inference_token_type) === '{"name":"usgb","kind":"usage_based"}' && token.created === "2026-09-14T08:12:33Z",
  );
  assert("inference token keeps the key prefix, cap, and usage", token.key_prefix === "hit_a1b2c3d4" && JSON.stringify(token.cost_cap) === '{"net":"100.00"}' && JSON.stringify(token.usage) === '{"net":"0.0000","gross":"0.0000"}');
  assert("inference token does not dump the nested type", !JSON.stringify(token).includes("Usage-based") && !JSON.stringify(token).includes("hourly"));

  const verboseModel = formatResult(
    { inference_models: [{ id: 7, name: "org/example-27b", icon: "PHN2Zy8+", deprecation: { announced: "2026-01-01T00:00:00Z" }, prices: { unbatched: { input: { net: "1.0000", gross: "1.1900" } } } }] },
    true,
  );
  assert("verbose inference model still returns the icon", verboseModel.includes("PHN2Zy") && verboseModel.includes("announced"));

  const serverType = compact({
    server_types: [{ id: 1, name: "cx23", cores: 2, prices: [{ location: "fsn1", price_monthly: { gross: "5.49" } }] }],
  }).items[0]!;
  assert("a server type price table stays out of the compact list", serverType.name === "cx23" && !("prices" in serverType) && !JSON.stringify(serverType).includes("5.49"));
}

// verbose is the escape hatch: the same server still carries prices and reverse DNS.
{
  const verbose = formatResult(
    { servers: [{ id: 1, name: "web", public_net: { ipv4: { ip: "203.0.113.9", dns_ptr: "web.example" } }, server_type: { name: "cx23", prices: [{ price_monthly: { gross: "5.49" } }] } }] },
    true,
  );
  assert("verbose still returns prices and reverse DNS", verbose.includes("price_monthly") && verbose.includes("dns_ptr"));
}

// A snapshot has no name. Its description is still untrusted text, so the data fence stays.
{
  const blocks = resultBlocks({ images: [{ id: 9, name: null, description: "db backup" }] }, false);
  assert("a description still carries the data fence", blocks.length === 2 && blocks[1]!.text === DATA_FENCE);
  assert("a result with neither names nor descriptions stays one block", resultBlocks({ actions: [{ id: 1, command: "start_server", status: "success", progress: 100 }] }, false).length === 1);
}

process.stdout.write(`\n${passed}/${total} compact-format checks passed\n`);
if (passed !== total) process.exitCode = 1;
