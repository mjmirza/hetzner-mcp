/**
 * Offline tests for a 429 rate_limit_exceeded response. Fetch is mocked.
 * Hetzner sends RateLimit-Limit, RateLimit-Remaining and RateLimit-Reset on that answer.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig, type HetznerConfig, type SurfaceName } from "../src/config.js";
import { HetznerApiError } from "../src/errors.js";
import { hetznerRequest } from "../src/http.js";
import { registerAllTools } from "../src/tools/register.js";

let passed = 0;
let total = 0;
function assert(label: string, cond: boolean): void {
  total++;
  if (cond) passed++;
  process.stdout.write(`${cond ? "OK  " : "FAIL"} ${label}\n`);
}

const realFetch = globalThis.fetch;
const cloud = loadConfig({ HETZNER_CLOUD_TOKEN: "goodtoken" });
const robot = loadConfig({ HETZNER_ROBOT_USER: "robot-user", HETZNER_ROBOT_PASSWORD: "pw" });

const RESET = 1_700_000_000;
const RESET_ISO = "2023-11-14T22:13:20.000Z";
const GENERIC = "Error when sending too many requests.";

function rateBody(message = GENERIC, code = "rate_limit_exceeded"): string {
  return JSON.stringify({ error: { code, message } });
}

const FULL = `The project's Hetzner API rate limit was reached. The hourly limit is 3600 requests. One request frees up about every second. The full quota recovers at ${RESET_ISO}. 0 requests remain in the current window.`;

interface Stub {
  calls: number;
  url: string;
}

function stub(status: number, body: string, headers?: Record<string, string>): Stub {
  const seen: Stub = { calls: 0, url: "" };
  globalThis.fetch = (async (url: URL | string) => {
    seen.calls++;
    seen.url = String(url);
    return new Response(body, { status, headers });
  }) as typeof fetch;
  return seen;
}

async function caught(cfg: HetznerConfig, surface: SurfaceName, path = "/servers"): Promise<HetznerApiError | Error> {
  try {
    await hetznerRequest(cfg, { surface, path });
    return new Error("request should have failed");
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
}

{
  assert("the sample reset instant is that UNIX time in UTC", new Date(RESET * 1000).toISOString() === RESET_ISO);

  const seen = stub(429, rateBody(), {
    "RateLimit-Limit": "3600",
    "RateLimit-Remaining": "0",
    "RateLimit-Reset": String(RESET),
  });
  const err = await caught(cloud, "cloud");
  assert(
    "429 with all headers names the limit, the wait and the recovery time",
    err instanceof HetznerApiError && err.status === 429 && err.code === "rate_limit_exceeded" && err.message === FULL,
  );
  assert("the rate limit message fits in a tool error", FULL.length <= 300);
  assert("a 429 is not retried", seen.calls === 1 && seen.url.startsWith("https://api.hetzner.cloud/"));
  assert("the new message does not keep the generic body text", err instanceof HetznerApiError && !err.message.includes(GENERIC));

  const box = stub(429, rateBody(), {
    "RateLimit-Limit": "3600",
    "RateLimit-Remaining": "0",
    "RateLimit-Reset": String(RESET),
  });
  const boxErr = await caught(cloud, "storagebox", "/storage_boxes");
  assert(
    "storage box 429 uses the same rate limit message",
    boxErr instanceof HetznerApiError && boxErr.message === FULL && boxErr.code === "rate_limit_exceeded" && box.url.startsWith("https://api.hetzner.com/"),
  );

  const missing = stub(429, rateBody());
  const missingErr = await caught(cloud, "cloud");
  assert(
    "429 with no rate limit headers keeps today's message",
    missingErr instanceof HetznerApiError && missingErr.status === 429 && missingErr.code === "rate_limit_exceeded" && missingErr.message === GENERIC && missing.calls === 1,
  );

  stub(429, rateBody(), {
    "RateLimit-Limit": "many",
    "RateLimit-Remaining": "-1",
    "RateLimit-Reset": "soon",
  });
  const bad = await caught(cloud, "cloud");
  assert(
    "429 with malformed headers keeps today's message",
    bad instanceof HetznerApiError && bad.code === "rate_limit_exceeded" && bad.message === GENERIC,
  );

  stub(429, rateBody(), {
    "RateLimit-Limit": "3600abc",
    "RateLimit-Remaining": "4",
    "RateLimit-Reset": String(RESET),
  });
  const partial = await caught(cloud, "cloud");
  const partialText = `The project's Hetzner API rate limit was reached. The full quota recovers at ${RESET_ISO}. 4 requests remain in the current window.`;
  assert(
    "a malformed limit is dropped and the valid headers are kept",
    partial instanceof HetznerApiError && partial.message === partialText && partial.code === "rate_limit_exceeded",
  );

  stub(429, rateBody(), {
    "RateLimit-Limit": "1000",
    "RateLimit-Reset": String(RESET),
  });
  const slower = await caught(cloud, "cloud");
  assert(
    "the wait is 3600 seconds divided by the hourly limit",
    slower instanceof HetznerApiError && slower.message === `The project's Hetzner API rate limit was reached. The hourly limit is 1000 requests. One request frees up about every 3.6 seconds. The full quota recovers at ${RESET_ISO}.`,
  );

  const otherBody = JSON.stringify({ error: { code: "invalid_input", message: "invalid input in field 'name': is too long" } });
  stub(422, otherBody, {
    "RateLimit-Limit": "3600",
    "RateLimit-Remaining": "0",
    "RateLimit-Reset": String(RESET),
  });
  const other = await caught(cloud, "cloud");
  assert(
    "a non-429 error is unchanged even when rate limit headers are present",
    other instanceof HetznerApiError && other.status === 422 && other.code === "invalid_input" && other.message === "invalid input in field 'name': is too long" && !other.message.includes("rate limit"),
  );

  const canary = `Bearer ${"A".repeat(48)}`;
  stub(429, rateBody(`leaked ${canary}`));
  const leaked = await caught(cloud, "cloud");
  assert(
    "a 429 without headers still redacts secrets",
    leaked instanceof HetznerApiError && leaked.message.includes("[REDACTED]") && !leaked.message.includes(canary) && !leaked.message.includes("A".repeat(40)),
  );

  stub(429, rateBody(`leaked ${canary}`), {
    "RateLimit-Limit": "3600",
    "RateLimit-Remaining": "0",
    "RateLimit-Reset": String(RESET),
  });
  const hidden = await caught(cloud, "cloud");
  assert(
    "the rate limit message does not repeat a secret from the body",
    hidden instanceof HetznerApiError && hidden.message === FULL && !hidden.message.includes(canary),
  );

  stub(429, JSON.stringify({ error: { code: "rate_limit_exceeded", message: "Robot refused the request." } }));
  const robotPlain = await caught(robot, "robot", "/server");
  assert(
    "robot 429 without the headers keeps its own message",
    robotPlain instanceof HetznerApiError && robotPlain.message === "Robot refused the request." && robotPlain.code === "rate_limit_exceeded",
  );

  const robotSeen = stub(429, rateBody("Robot refused the request."), {
    "RateLimit-Limit": "3600",
    "RateLimit-Remaining": "1",
    "RateLimit-Reset": String(RESET),
  });
  const robotTold = await caught(robot, "robot", "/server");
  assert(
    "robot 429 that sends the same headers says when the quota recovers",
    robotTold instanceof HetznerApiError &&
      robotTold.code === "rate_limit_exceeded" &&
      robotTold.message === `The project's Hetzner API rate limit was reached. The hourly limit is 3600 requests. One request frees up about every second. The full quota recovers at ${RESET_ISO}. 1 request remains in the current window.` &&
      robotSeen.url.startsWith("https://robot-ws.your-server.de/") &&
      robotSeen.calls === 1,
  );

  stub(429, rateBody(), {
    "RateLimit-Limit": "3600",
    "RateLimit-Remaining": "0",
    "RateLimit-Reset": String(RESET),
  });
  const server = new McpServer({ name: "hetzner-mcp", version: "test" });
  registerAllTools(server, cloud, {});
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const tool = (await client.callTool({ name: "cloud_request", arguments: { method: "GET", path: "/servers" } })) as { content: Array<{ text: string }>; isError?: boolean };
  await client.close();
  const toolText = tool.content.map((c) => c.text).join("\n");
  assert(
    "the tool error shows the recovery time to the caller",
    tool.isError === true && toolText.includes(RESET_ISO) && toolText.includes("hourly limit is 3600") && toolText.includes("every second"),
  );
}

globalThis.fetch = realFetch;
process.stdout.write(`\n${passed}/${total} rate-limit checks passed\n`);
if (passed !== total) process.exitCode = 1;
