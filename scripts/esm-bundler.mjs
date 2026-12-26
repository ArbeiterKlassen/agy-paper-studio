import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, posix, resolve, sep } from 'node:path';

function normalizeModuleId(relPosix) {
  const cleaned = posix.normalize(relPosix.replace(/\\/g, '/'));
  return cleaned.startsWith('/') ? cleaned : `/${cleaned}`;
}

function resolveInside(publicDir, relPath) {
  const root = resolve(publicDir);
  const abs = resolve(root, relPath.replace(/^\/+/, ''));
  if (abs !== root && !abs.startsWith(root + sep)) {
    throw new Error(`Module path escapes public directory: ${relPath}`);
  }
  return abs;
}

function resolveRelativeId(fromId, spec) {
  const baseDir = posix.dirname(fromId);
  return normalizeModuleId(posix.join(baseDir, spec));
}

function transformImports(code, fromId, onDep) {
  // Handle: import { ... } from './rel.js' (single or multi-line)
  let out = code.replace(
    /^[ \t]*import[ \t]*\{([\s\S]*?)\}[ \t]*from[ \t]*['"](\.[^'"]+)['"][ \t]*;?/gm,
    (_m, names, spec) => {
      const targetId = resolveRelativeId(fromId, spec);
      onDep(targetId);
      const mapped = names
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => {
          const asMatch = part.match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/);
          return asMatch ? `${asMatch[1]}: ${asMatch[2]}` : part;
        })
        .join(', ');
      return `const { ${mapped} } = __req(${JSON.stringify(targetId)});`;
    }
  );

  // Handle: import * as ns from './rel.js'
  out = out.replace(
    /^[ \t]*import[ \t]*\*[ \t]+as[ \t]+([A-Za-z_$][\w$]*)[ \t]+from[ \t]*['"](\.[^'"]+)['"][ \t]*;?/gm,
    (_m, ns, spec) => {
      const targetId = resolveRelativeId(fromId, spec);
      onDep(targetId);
      return `const ${ns} = __req(${JSON.stringify(targetId)});`;
    }
  );

  // Handle: import def from './rel.js'
  out = out.replace(
    /^[ \t]*import[ \t]+([A-Za-z_$][\w$]*)[ \t]+from[ \t]*['"](\.[^'"]+)['"][ \t]*;?/gm,
    (_m, def, spec) => {
      const targetId = resolveRelativeId(fromId, spec);
      onDep(targetId);
      return `const ${def} = __req(${JSON.stringify(targetId)}).default;`;
    }
  );

  // Handle: import './rel.js' (side-effect only)
  out = out.replace(
    /^[ \t]*import[ \t]*['"](\.[^'"]+)['"][ \t]*;?/gm,
    (_m, spec) => {
      const targetId = resolveRelativeId(fromId, spec);
      onDep(targetId);
      return `__req(${JSON.stringify(targetId)});`;
    }
  );

  return out;
}

function transformExports(code) {
  /** @type {Array<{ exported: string, local: string }>} */
  const bindings = [];
  const addBinding = (exported, local = exported) => {
    bindings.push({ exported, local });
  };

  // export default ...
  let out = code.replace(/^[ \t]*export[ \t]+default[ \t]+/gm, () => '__exp.default = ');

  // export async function name(
  out = out.replace(
    /^[ \t]*export[ \t]+async[ \t]+function[ \t]+([A-Za-z_$][\w$]*)/gm,
    (_m, name) => {
      addBinding(name);
      return `async function ${name}`;
    }
  );

  // export function name(
  out = out.replace(
    /^[ \t]*export[ \t]+function[ \t]+([A-Za-z_$][\w$]*)/gm,
    (_m, name) => {
      addBinding(name);
      return `function ${name}`;
    }
  );

  // export class name
  out = out.replace(
    /^[ \t]*export[ \t]+class[ \t]+([A-Za-z_$][\w$]*)/gm,
    (_m, name) => {
      addBinding(name);
      return `class ${name}`;
    }
  );

  // export const/let/var name
  out = out.replace(
    /^[ \t]*export[ \t]+(const|let|var)[ \t]+([A-Za-z_$][\w$]*)/gm,
    (_m, kw, name) => {
      addBinding(name);
      return `${kw} ${name}`;
    }
  );

  // export { a, b as c }
  out = out.replace(/^[ \t]*export[ \t]*\{([\s\S]*?)\}[ \t]*;?/gm, (_m, names) => {
    for (const raw of names.split(',')) {
      const part = raw.trim();
      if (!part) continue;
      const asMatch = part.match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/);
      if (asMatch) addBinding(asMatch[2], asMatch[1]);
      else addBinding(part, part);
    }
    return '';
  });

  // Define live getters at the top of the closure so hoisted functions work
  // seamlessly even with circular module dependencies.
  const getterLines = bindings.map(
    ({ exported, local }) =>
      `Object.defineProperty(__exp, ${JSON.stringify(exported)}, { enumerable: true, get: () => ${local} });`
  );

  return getterLines.length ? `${getterLines.join('\n')}\n${out}` : out;
}

export function createEsmBundler(publicDir) {
  const rootDir = resolve(publicDir);
  /** @type {Map<string, { sig: string, code: string }>} */
  const cache = new Map();

  function collectGraph(entryId) {
    const visited = new Set();
    /** @type {Map<string, { abs: string, raw: string, deps: string[], sig: string }>} */
    const modules = new Map();
    const queue = [entryId];

    while (queue.length > 0) {
      const id = queue.shift();
      if (visited.has(id)) continue;
      visited.add(id);

      const abs = resolveInside(rootDir, id);
      if (!existsSync(abs)) {
        throw new Error(`Module not found: ${id} (${abs})`);
      }
      const st = statSync(abs);
      const raw = readFileSync(abs, 'utf8');
      /** @type {string[]} */
      const deps = [];
      const withImports = transformImports(raw, id, (depId) => {
        deps.push(depId);
        if (!visited.has(depId)) queue.push(depId);
      });
      const transformed = transformExports(withImports);
      modules.set(id, {
        abs,
        raw: transformed,
        deps,
        sig: `${id}:${st.mtimeMs}:${st.size}`,
      });
    }
    return modules;
  }

  function signatureFor(entryId) {
    const modules = collectGraph(entryId);
    const sig = [...modules.values()].map((m) => m.sig).sort().join('|');
    return { sig, modules };
  }

  function bundle(entryRelPath = '/app.js') {
    const entryId = normalizeModuleId(entryRelPath);
    const { sig, modules } = signatureFor(entryId);
    const cached = cache.get(entryId);
    if (cached && cached.sig === sig) {
      return cached.code;
    }

    const parts = [
      '(function () {',
      '  "use strict";',
      '  var __mods = Object.create(null);',
      '  var __cache = Object.create(null);',
      '  function __req(id) {',
      '    if (__cache[id]) return __cache[id].exports;',
      '    var fn = __mods[id];',
      '    if (!fn) throw new Error("Module not found in bundle: " + id);',
      '    var mod = { exports: {} };',
      '    __cache[id] = mod;',
      '    fn(mod.exports, __req);',
      '    return mod.exports;',
      '  }',
    ];

    for (const [id, info] of modules.entries()) {
      parts.push(`  __mods[${JSON.stringify(id)}] = function (__exp, __req) {`);
      parts.push(info.raw);
      parts.push('\n  };');
    }

    parts.push(`  __req(${JSON.stringify(entryId)});`);
    parts.push('})();\n');

    const code = parts.join('\n');
    cache.set(entryId, { sig, code });
    return code;
  }

  return { bundle, rootDir, dirname };
}
