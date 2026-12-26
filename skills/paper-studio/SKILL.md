---
name: paper-studio
description: Operate the local Paper Studio workbench inside Antigravity — inspect paper project status, audit numeric consistency, verify figures, run pre-submission checks, and open the shared Paper Studio side panel.
---

# Paper Studio (`agy-paper-studio`)

Paper Studio connects Antigravity to your local `paper-platform` backend (`127.0.0.1:7717`), sharing the **same single running process** with Codex and DeepSeek Harness.

## Sidecar Panel

Open the interactive side panel directly in the right auxiliary pane:

[Paper Studio](sidecar://agy-paper-studio/paper-studio/)

## Core MCP Tools (`paper_studio`)

- `paper_status` — inspect registered project status, missing items, and active root.
- `paper_health` — run workspace health diagnostics.
- `paper_read_section` — read a specific manuscript section cleanly.
- `paper_precheck` — run pre-submission structural and consistency checks.
- `paper_num_audit` — audit numerical consistency across manuscript text, tables, and ledger.
- `paper_fig_check` — check figure references, assets, and formatting issues.
- `paper_help` — inspect full tool usage and optional arguments.

## Recommended Flow

1. Start with `paper_status` to confirm the active paper workspace.
2. Read only needed sections via `paper_read_section`.
3. Audit claims and numbers with `paper_num_audit` and `paper_fig_check`.
4. Finish with `paper_precheck` before compilation or submission.
