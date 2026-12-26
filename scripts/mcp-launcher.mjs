#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import process from 'node:process';
import { resolveConfig } from './config.mjs';

const cfg = resolveConfig();

if (!existsSync(cfg.mcpEntry)) {
  process.stderr.write(
    `[agy-paper-studio] 找不到 Paper Studio MCP 入口：${cfg.mcpEntry}\n` +
    `[agy-paper-studio] 请重新运行 install.ps1 -PaperPlatformRoot <路径> 或设置环境变量 PAPER_PLATFORM_ROOT。\n` +
    `[agy-paper-studio] Missing Paper Studio MCP entry. Re-run install.ps1 -PaperPlatformRoot <path> or set PAPER_PLATFORM_ROOT.\n`
  );
  process.exit(1);
}

const child = spawn(process.execPath, [cfg.mcpEntry], {
  cwd: dirname(cfg.mcpEntry),
  stdio: 'inherit',
  env: {
    ...process.env,
    PAPER_MCP_SET: cfg.mcpSet,
  },
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    if (!child.killed) {
      try {
        child.kill(sig);
      } catch {
        // ignore if already exited
      }
    }
  });
}

child.on('error', (err) => {
  process.stderr.write(`[agy-paper-studio] 启动 MCP server 失败：${err.message}\n`);
  process.exit(1);
});

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
