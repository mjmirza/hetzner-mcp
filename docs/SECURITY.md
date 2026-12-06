# Security Model

Security is the first priority of this project. This document states the threat model
and the control for each threat. Every control is in the code and exercised by the eval
harness where possible.

## Assets to protect

1. The Hetzner Cloud API token and the Robot webservice password.
2. The user's Hetzner account, so the tool cannot be tricked into destructive or costly
   actions, or into talking to a host that is not Hetzner.

## Threats and controls

| Threat | Control | Where |
|---|---|---|
| Credential leaks into logs or error text | All error text passes through a secret redactor that strips Bearer and Basic auth and high entropy tokens | src/errors.ts redactSecrets |
| SSRF, the tool tricked into calling another host | The generic tools accept only a relative path. Full URLs, protocol relative URLs, path traversal, and control characters are rejected | src/security.ts normalizePath |
| Redirect to an attacker host | fetch uses redirect error, so any redirect fails rather than being followed | src/http.ts |
| Hung or slow endpoint stalls the agent | Every request has a hard timeout via AbortSignal | src/http.ts |
| Malformed or hostile tool input | Every tool validates input with a zod schema | src/tools |
| Accidental spend | Cost guard blocks billed creation unless confirm is true *and* HETZNER_MCP_ALLOW_BILLED=1, and shows the live price first. Unset ALLOW_BILLED hard-blocks billed creation | src/cost.ts, src/tools/generic.ts, src/config.ts |
| Accidental data loss / downtime | Destructive guard. DELETE and free actions that power off, rebuild, reset, or rotate credentials require confirm true | src/cost.ts classifyDestructive, src/tools/generic.ts |
| Unwanted writes in a sensitive environment | Read-only mode does not register the curated write tools. The generic request tools stay, because they also read, and they refuse every write method. A write handler still refuses if it is registered directly | src/config.ts, src/tools/register.ts, src/tools/generic.ts, src/tools/write.ts |
| Secrets committed to git | .gitignore excludes .env and token files. The token lives only in the environment | .gitignore |
| Oversized responses leaking or bloating context | Responses are capped and compacted by default | src/format.ts |

Tool annotations are not a row in this table. They tell a client what a tool does. They do not block anything.

## Tool annotations

Each tool sets MCP `annotations` so a client can tell a read from a write, and a delete from an additive create. List, get, audit, map, spend, and capacity set `readOnlyHint` true. Creates, attaches, and assigns set `readOnlyHint` false and `destructiveHint` false. Deletes, detaches, unassigns, and the three raw request tools set `readOnlyHint` false and `destructiveHint` true. The request tools can send any method, including power-off, rebuild, and DELETE, so they take that cautious hint. Reads also set `destructiveHint` false, because the spec default is true and that default is what made an unannotated list look destructive. Reads set `idempotentHint` true, because a repeat does not change the account. Writes leave it false. A second create is another resource or an error, and a second delete is not a guaranteed no-op.

`openWorldHint` is true for every tool that calls the Hetzner API, because the account is an external world this server does not define, and false only for `contribute_or_report`, which builds a link in process and does not call out.

These fields are hints. The [tool annotations schema](https://modelcontextprotocol.io/specification/2025-11-25/schema#toolannotations) says every property is a hint, not a guarantee of behavior, and the [tools page](https://modelcontextprotocol.io/specification/2025-11-25/server/tools) says clients must treat tool annotations as untrusted unless they come from a trusted server. The cost guard, the confirm requirement, read-only mode, and the checks in `src/security.ts` and `src/cost.ts` still decide what runs. An annotation never skips or weakens them.

`HETZNER_MCP_READONLY=1` does not register a tool whose whole purpose is a write. That is every curated tool with `readOnlyHint` false: the creates, deletes, attaches, detaches, and assigns. The three request tools also have `readOnlyHint` false, and they stay, because they mix reads and writes. Their write methods are still refused.

## What is verified by the eval harness

- SSRF path rejection, protocol relative rejection, path traversal rejection, normal path acceptance.
- Cost classification for billed and free operations.
- Secret redaction of a Bearer token.

See docs/AUDIT.md for the live run.

## Responsible disclosure

If you find a security issue, open a private advisory on the GitHub repository rather than
a public issue. Do not include a real token in any report.
