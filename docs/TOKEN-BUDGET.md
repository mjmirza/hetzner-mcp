# Token Budget

An MCP that floods the model context is expensive and slow. This server is designed to be
token efficient on purpose.

## Tool surface

- 59 tools total. 3 generic per surface request tools, 27 curated read tools, 24 curated
  write tools, infra_map, infra_audit, spend_history, find_capacity, and 1 contribute tool. Titles and descriptions are
  kept short. infra_map returns a text summary by default and Mermaid only on request.
- The 24 curated write tools cover create, delete, attach, detach, and assign for servers,
  volumes, networks, firewalls, load balancers, floating and primary IPs, SSH keys, and
  placement groups. Every billed create needs confirm, and every delete needs confirm.
- The 3 generic tools alone give complete coverage of every endpoint, so the curated tools
  are an ergonomic, safer convenience, not a requirement. A caller with a tight tool budget
  can rely on the generic tools plus the reads.
- `HETZNER_MCP_READONLY=1` leaves the 24 curated write tools unregistered. The list is then
  35 tools (about 6,500 tokens), or 8 with `HETZNER_MCP_TOOLS=lean` (about 2,400 tokens):
  the 3 generic request tools, `infra_map`, `infra_audit`, `spend_history`, `find_capacity`,
  and `contribute_or_report`. The request tools still read, and they still refuse write methods.

## Response discipline

- List responses are compacted by default. Each item keeps a small set of useful fields:
  id, name, status, type, and its address. A server or load balancer address lives under
  public_net, so the compact view copies that out as ipv4 and ipv6. A volume keeps its size
  and the server it is attached to, a network keeps its IP range, an image keeps its
  description and size, and a floating IP keeps its home location. The rest of the payload
  stays out unless verbose is true.
- A hard size cap of 24000 characters, roughly 6000 tokens, is applied to every response,
  with a truncation hint that tells the caller to narrow with an id or a query.
- verbose true returns the full payload only when the caller actually needs it.

## Why this matters

Hetzner list endpoints can be large. Returning the raw payload of images, server types, or
pricing would spend thousands of tokens per call. The compact projection turns a typical
list into a short, scannable summary, and the cap guarantees no single call can blow the
budget. The result is a server that stays cheap to keep connected.

## How to measure

Connect the server and call a few tools, then compare the compact output against verbose
true on the same call. The compact view is usually an order of magnitude smaller.
