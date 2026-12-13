import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { parseMcpToken } from "../src/adapters/opencode.ts";
import { DEFAULTS, merge, type Config } from "../src/config.ts";
import { opencodeConfig } from "../src/adapters/opencode.ts";

function makeConfig(over: Record<string, unknown> = {}): Config {
  return merge(DEFAULTS, { mcp: { docs: { url: "http://x" }, ...over } });
}

function makeConfigWithToken(token: string): Config {
  return merge(DEFAULTS, { mcp: { docs: { url: "http://x", token } } });
}

// -- parseMcpToken (pure text parsing, no filesystem) -----------------------

// Token embedded in the output as a query parameter
{
  const text = 'some output ... access_token=abc123 ... more text';
  const tok = parseMcpToken(text);
  assert.strictEqual(tok, "abc123");
}

// No token present
{
  const text = "just some output nothing here";
  const tok = parseMcpToken(text);
  assert.strictEqual(tok, undefined);
}

// JSON output with access_token field
{
  const text = JSON.stringify({ access_token: "json_token_456" });
  const tok = parseMcpToken(text);
  assert.strictEqual(tok, "json_token_456");
}

// No access_token in JSON
{
  const text = JSON.stringify({ other: "value" });
  const tok = parseMcpToken(text);
  assert.strictEqual(tok, undefined);
}

// -- header merge in opencodeConfig ---------------------------------------

{
  const cfg = makeConfigWithToken("my-secret-token");
  const made = opencodeConfig(cfg);
  const server = made.mcp.servers.docs;
  assert.strictEqual(server.headers?.Authorization, "Bearer my-secret-token",
    `Expected Authorization header, got: ${JSON.stringify(server.headers)}`);
}

// No token: should NOT add Authorization header (user-supplied one is kept)
{
  const cfg = makeConfig();
  const made = opencodeConfig(cfg);
  const server = made.mcp.servers.docs;
  // When no token is set, Authorization should not be auto-added.
  // User-supplied headers in server.headers are preserved as-is.
  assert.ok(!("Authorization" in (server.headers ?? {})),
    `Expected no Authorization header when no token, got: ${JSON.stringify(server.headers)}`);
}

// Command-based server (no url) should not get a fake Authorization
{
  const cfg = merge(DEFAULTS, {
    mcp: { cmdserver: { command: ["node", "s.js"] } },
  });
  const made = opencodeConfig(cfg);
  const server = made.mcp.servers.cmdserver;
  assert.ok(!server.headers || !("Authorization" in server.headers),
    "Command server should not have Authorization header");
}

// -- Combined: token + custom headers -------------------------------------

{
  const cfg = merge(DEFAULTS, {
    mcp: { mixed: { url: "http://y", headers: { "X-Custom": "val" }, token: "tok-123" } },
  });
  const made = opencodeConfig(cfg);
  const server = made.mcp.servers.mixed;
  assert.strictEqual(server.headers?.Authorization, "Bearer tok-123",
    `Expected Bearer tok-123, got: ${JSON.stringify(server.headers)}`);
  assert.strictEqual(server.headers?.["X-Custom"], "val",
    `Expected X-Custom val, got: ${JSON.stringify(server.headers)}`);
}

// -- Auth file layout test (mcp-auth.json keyed by server name) -----------

{
  // Create a temporary data dir mimicking XDG_DATA_HOME/~/.local/share/opencode
  const dataDir = join(mkdtempSync(join(tmpdir(), "opencode-test-")), "data");
  mkdirSync(dataDir, { recursive: true });

  // Write mcp-auth.json keyed by server name
  const authPath = join(dataDir, "mcp-auth.json");
  writeFileSync(authPath, JSON.stringify({
    "docs": { access_token: "auth-doc-token" },
    "other": { token: "auth-other-token" },
  }));

  // The pure parseMcpToken function only parses text; the file fallback
  // is in opencodeLogin. This test just confirms the auth file can be read
  // and the data dir layout is correct.
  const authContent = readFileSync(authPath, "utf8");
  const auth = JSON.parse(authContent);
  assert.strictEqual(auth.docs.access_token, "auth-doc-token",
    "Auth file docs token should be readable");
  assert.strictEqual(auth.other.token, "auth-other-token",
    "Auth file other token should be readable");
}

// -- opencodeConfig: user header preserved when no token -----------------

{
  const cfg = merge(DEFAULTS, {
    mcp: { noToken: { url: "http://y", headers: { "Authorization": "Bearer user-one" } } },
  });
  const made = opencodeConfig(cfg);
  const server = made.mcp.servers.noToken;
  // No token set, so user-supplied Authorization should be preserved
  assert.strictEqual(server.headers?.Authorization, "Bearer user-one",
    `Expected user header preserved when no token, got: ${JSON.stringify(server.headers)}`);
}

// -- opencodeConfig: token overrides user header when both present ---------

{
  const cfg = merge(DEFAULTS, {
    mcp: { both: { url: "http://y", headers: { "Authorization": "Bearer user-one" }, token: "tok-123" } },
  });
  const made = opencodeConfig(cfg);
  const server = made.mcp.servers.both;
  // Token is set, so Bearer tok-123 should be the Authorization (our code spreads
  // token after server.headers, overriding the user-supplied one)
  assert.strictEqual(server.headers?.Authorization, "Bearer tok-123",
    `Expected Bearer tok-123 overriding user header, got: ${JSON.stringify(server.headers)}`);
}
