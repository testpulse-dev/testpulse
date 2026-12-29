# Testpulse MCP Server

Testpulse ships with a built-in **Model Context Protocol (MCP)** server over `stdio` (`npx testpulse mcp`) so AI coding agents can run static test-quality analysis, inspect OpenAPI security-coverage gaps, and query the rule registry directly inside your workspace — with zero cloud dependency.

## Quick start

```bash
npx testpulse mcp
# or pin an explicit workspace root:
npx testpulse mcp --root ./path/to/repo
```

- Transport: `stdio` (newline-delimited JSON-RPC 2.0, MCP protocol `2025-03-26`).
- `stdout` carries **only** JSON-RPC frames; all diagnostic messages go to `stderr`.

---

## Exposed tools

Every tool is read-only and declares MCP annotations (`readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`):

| Tool | Purpose | Key parameters |
| --- | --- | --- |
| `testpulse_analyze` | Static test-quality & security-hygiene analysis on a directory or file(s); returns score, grade, counts, optional `parseErrors`, and findings with fix suggestions. | `path` (default `.`), `files` (optional array), `skipIgnores`, `skipInlineIgnores`, `skipBaseline`, `maxFindings` (1–500, default 100) |
| `testpulse_security_coverage` | OpenAPI × tests matrix (401, 403, BOLA/IDOR, 400/422 input validation) across Playwright, Karate, Cypress, Vitest/Jest API, and REST Assured tests, returning gaps sorted by risk. | `testsPath` (required), `openapiPath` (required), `openapiBase` (optional git ref for diff-only mode) |
| `testpulse_list_rules` | Lists built-in Testpulse rules with category, frameworks, default severity, enabled-by-default flag, and description. | `framework` (`playwright\|karate\|cucumber\|selenium\|cypress\|vitest\|jest`), `category` (`ai-slop\|security-hygiene\|ai-app`) |

---

## Client configuration

### Claude Code

Add via the CLI:

```bash
claude mcp add testpulse -- npx -y testpulse mcp
```

Or add to `.mcp.json` in your repository root:

```json
{
  "mcpServers": {
    "testpulse": {
      "command": "npx",
      "args": ["-y", "testpulse", "mcp"]
    }
  }
}
```

### Cursor

Add to `.cursor/mcp.json` (project) or `~/.cursor/mcp.json` (global):

```json
{
  "mcpServers": {
    "testpulse": {
      "command": "npx",
      "args": ["-y", "testpulse", "mcp"]
    }
  }
}
```

### VS Code

Add to `.vscode/mcp.json`:

```json
{
  "servers": {
    "testpulse": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "testpulse", "mcp"]
    }
  }
}
```

### Antigravity

Add to your Antigravity MCP servers configuration (`~/.gemini/antigravity/mcp_config.json` or workspace MCP settings):

```json
{
  "mcpServers": {
    "testpulse": {
      "command": "npx",
      "args": ["-y", "testpulse", "mcp"]
    }
  }
}
```

---

## Security & guardrails

- **Workspace confinement**: all `path`, `files`, `testsPath`, and `openapiPath` arguments are resolved with `realpath` and rejected if they contain null bytes, escape the workspace root via `..` or absolute paths, or traverse symlinks pointing outside the workspace.
- **Secret redaction**: `redactSecrets()` is applied to every tool response before it is written to `stdout`.
- **Resource limits**: per-request input size cap (2 MB), per-tool execution timeout (30 s), and response size cap (512 KB).
- **No network calls**: all three tools run 100% locally.
