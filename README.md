# agy-paper-studio

Native **Google Antigravity** Sidecar panel & MCP plugin for **Paper Studio** (`paper-platform`).

专为 **Google Antigravity** 打造的 Paper Studio 原生右侧辅助面板（Sidecar）与 MCP 插件——与 **Codex**、**DeepSeek Harness (DSH)** **共享同一个本机后台进程**（默认 `http://127.0.0.1:7717`），不会重复拉起第二个服务。

---

## Architecture / 架构

- **Single shared backend process（三端共用单进程）**:
  - The Antigravity Sidecar (`sidecars/paper-studio/sidecar.mjs`) probes `http://127.0.0.1:7717/api/health`.
  - If Paper Studio is already running (started by Codex, DSH, or standalone), the sidecar **reuses the existing PID** directly.
  - Only when offline does it spawn `paper-platform/packages/panel/server.mjs` detached (`unref()`), and exiting Antigravity **never kills** the shared backend.
- **Zero-dependency loopback proxy**:
  - Enforces loopback-only `Host` and `Origin` headers.
  - Supports Antigravity's optional sidecar token (`--token=` / `ANTIGRAVITY_SIDECAR_UI_TOKEN`) via header, bearer token, or query-to-cookie exchange.
  - Rewrites loopback `Origin` to the upstream backend origin so write endpoints (`/api/action`, `/api/projects/select`) work seamlessly inside Antigravity's Auxiliary Pane.
- **MCP integration (`scripts/mcp-launcher.mjs`)**:
  - Launches `<paper-platform>/packages/mcp/src/index.mjs` cleanly over stdio (`PAPER_MCP_SET=core` by default).
  - Keeps `stdout` strictly clean for JSON-RPC; diagnostics go to `stderr` only.

## Requirements / 环境要求

- Node.js `>= 20`
- Local checkout of `paper-platform` containing:
  - `packages/panel/server.mjs`
  - `packages/mcp/src/index.mjs`
- Google Antigravity Desktop

## Installation / 安装

### Windows (PowerShell)

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -PaperPlatformRoot "D:\path\to\paper-platform"
```

Optional flags: `-Port 7717`, `-HostAddress 127.0.0.1`, `-McpSet core`, `-NodePath <path-to-node.exe>`.

### macOS / Linux

```sh
sh ./install.sh /path/to/paper-platform
```

The installer copies the plugin into `~/.gemini/config/plugins/agy-paper-studio`, writes a git-ignored `.paper-studio-config.json` with your local `paper-platform` path, and pins `sidecars/paper-studio/sidecar.json` to your resolved Node executable.

Restart Antigravity (or refresh Customizations) to surface the **Paper Studio** panel in the Auxiliary Pane **`+`** menu.

## Verification / 测试

```bash
node --test tests/sidecar.test.mjs
```

Tests verify:
1. Rejection of non-loopback `Host` and `Origin` headers (`403`).
2. Reverse-proxying GET/POST requests and rewriting loopback `Origin` for upstream write guards.
3. Optional sidecar auth token enforcement and query-to-cookie exchange (`401` / `200`).
4. Live single-process reuse against an active `http://127.0.0.1:7717` instance (skipped cleanly if offline).

## Configuration / 配置

Override defaults via environment variables or the installed `.paper-studio-config.json`:

| Env Var | Config Key | Default | Description |
| :--- | :--- | :--- | :--- |
| `PAPER_PLATFORM_ROOT` | `platformRoot` | `../paper-platform` | Local path to `paper-platform` |
| `PAPER_STUDIO_HOST` | `host` | `127.0.0.1` | Shared backend bind host |
| `PAPER_STUDIO_PORT` | `port` | `7717` | Shared backend port |
| `PAPER_MCP_SET` | `mcpSet` | `core` | MCP tool set forwarded to `paper-studio-mcp` |

## Uninstall / 卸载

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1
```

Uninstalling removes `~/.gemini/config/plugins/agy-paper-studio` and leaves the shared Paper Studio backend untouched.

## License

[MIT + No Capture (MITNC-1.1)](LICENSE)
