import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = resolve(HERE, '..');
export const CONFIG_FILE = join(PLUGIN_ROOT, '.paper-studio-config.json');

export function readLocalConfig(configPath = CONFIG_FILE) {
  if (!existsSync(configPath)) return {};
  try {
    const raw = JSON.parse(readFileSync(configPath, 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

export function resolveConfig(options = {}) {
  const env = options.env || process.env;
  const cfg = options.config || readLocalConfig(options.configPath);
  const pluginRoot = options.pluginRoot || PLUGIN_ROOT;

  const platformRootRaw =
    (env.PAPER_PLATFORM_ROOT || '').trim() ||
    (typeof cfg.platformRoot === 'string' ? cfg.platformRoot.trim() : '') ||
    resolve(pluginRoot, '..', 'paper-platform');

  const portRaw = Number(env.PAPER_STUDIO_PORT || cfg.port || 7717);
  const port = Number.isInteger(portRaw) && portRaw > 0 && portRaw <= 65535 ? portRaw : 7717;
  const host = ((env.PAPER_STUDIO_HOST || '').trim() || (typeof cfg.host === 'string' ? cfg.host.trim() : '') || '127.0.0.1');
  const mcpSet = ((env.PAPER_MCP_SET || '').trim() || (typeof cfg.mcpSet === 'string' ? cfg.mcpSet.trim() : '') || 'core');
  const nodePath = (typeof cfg.nodePath === 'string' && cfg.nodePath.trim()) || process.execPath;

  return {
    pluginRoot,
    platformRoot: resolve(platformRootRaw),
    host,
    port,
    mcpSet,
    nodePath,
    panelEntry: join(resolve(platformRootRaw), 'packages', 'panel', 'server.mjs'),
    mcpEntry: join(resolve(platformRootRaw), 'packages', 'mcp', 'src', 'index.mjs'),
  };
}
