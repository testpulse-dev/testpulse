import { createRequire } from 'module'
import { mkdirSync, readFileSync, statSync } from 'fs'
import path from 'path'
import { fileURLToPath, pathToFileURL } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const cliPkgPath = path.join(repoRoot, 'packages', 'cli', 'package.json')
const webPkgPath = path.join(repoRoot, 'apps', 'web', 'package.json')

function resolveEsbuildPath() {
  const attempts = [
    { from: cliPkgPath, via: 'tsx/package.json' },
    { from: webPkgPath, via: 'vite/package.json' },
  ]
  for (const { from, via } of attempts) {
    try {
      const r1 = createRequire(from)
      const pkg = r1.resolve(via)
      const r2 = createRequire(pkg)
      return r2.resolve('esbuild')
    } catch {
      // try next resolution chain
    }
  }
  try {
    const r = createRequire(path.join(repoRoot, 'package.json'))
    return r.resolve('esbuild')
  } catch {
    throw new Error('Unable to resolve esbuild via tsx/package.json or vite/package.json')
  }
}

const PATH_SHIM_SOURCE = `
function normalizeParts(parts, allowAboveRoot) {
  const res = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p || p === '.') continue;
    if (p === '..') {
      if (res.length > 0 && res[res.length - 1] !== '..') {
        res.pop();
      } else if (allowAboveRoot) {
        res.push('..');
      }
    } else {
      res.push(p);
    }
  }
  return res;
}

export const sep = '/';
export const delimiter = ':';

export function isAbsolute(p) {
  return typeof p === 'string' && p.startsWith('/');
}

export function normalize(p) {
  if (!p) return '.';
  const abs = isAbsolute(p);
  const trailing = p.endsWith('/');
  const norm = normalizeParts(p.split('/'), !abs).join('/');
  let out = (abs ? '/' : '') + norm;
  if (!out) out = abs ? '/' : '.';
  if (trailing && out !== '/' && !out.endsWith('/')) out += '/';
  return out;
}

export function join(...paths) {
  const joined = paths.filter(Boolean).join('/');
  return joined ? normalize(joined) : '.';
}

export function resolve(...paths) {
  let resolved = '';
  let abs = false;
  for (let i = paths.length - 1; i >= -1 && !abs; i--) {
    const p = i >= 0 ? paths[i] : '/';
    if (!p) continue;
    resolved = p + (resolved ? '/' + resolved : '');
    abs = p.startsWith('/');
  }
  const norm = normalizeParts(resolved.split('/'), !abs).join('/');
  return (abs ? '/' : '') + norm || '/';
}

export function dirname(p) {
  if (!p) return '.';
  const s = String(p);
  const idx = s.lastIndexOf('/');
  if (idx < 0) return '.';
  if (idx === 0) return '/';
  return s.slice(0, idx) || '/';
}

export function basename(p, ext) {
  if (!p) return '';
  const s = String(p).replace(/\\/+$/, '');
  const idx = s.lastIndexOf('/');
  let base = idx >= 0 ? s.slice(idx + 1) : s;
  if (ext && base.endsWith(ext)) {
    base = base.slice(0, base.length - ext.length);
  }
  return base;
}

export function extname(p) {
  const base = basename(p);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return '';
  return base.slice(dot);
}

export function relative(from, to) {
  const fromParts = resolve(from).split('/').filter(Boolean);
  const toParts = resolve(to).split('/').filter(Boolean);
  let i = 0;
  while (i < fromParts.length && i < toParts.length && fromParts[i] === toParts[i]) i++;
  const ups = fromParts.slice(i).map(() => '..');
  return ups.concat(toParts.slice(i)).join('/') || '';
}

export function parse(p) {
  const s = String(p || '');
  const root = s.startsWith('/') ? '/' : '';
  const dir = dirname(s);
  const base = basename(s);
  const ext = extname(s);
  const name = ext ? base.slice(0, base.length - ext.length) : base;
  return { root, dir: dir === '.' ? '' : dir, base, ext, name };
}

export function format(obj) {
  if (!obj) return '';
  const dir = obj.dir || obj.root || '';
  const base = obj.base || ((obj.name || '') + (obj.ext || ''));
  if (!dir) return base;
  return dir.endsWith('/') ? dir + base : dir + '/' + base;
}

export const posix = {
  sep,
  delimiter,
  isAbsolute,
  normalize,
  join,
  resolve,
  dirname,
  basename,
  extname,
  relative,
  parse,
  format,
};

const pathApi = { ...posix, posix, win32: posix };
export default pathApi;
`

const FS_SHIM_SOURCE = `
const notSupported = () => { throw new Error('fs is not available in browser playground'); };
export const existsSync = () => false;
export const readFileSync = notSupported;
export const writeFileSync = notSupported;
export const statSync = notSupported;
export const lstatSync = notSupported;
export const readdirSync = () => [];
export const realpathSync = Object.assign((p) => p, { native: (p) => p });
export const mkdirSync = notSupported;
export const watch = notSupported;
export const watchFile = notSupported;
export const unwatchFile = () => {};
export const promises = {
  readFile: async () => notSupported(),
  writeFile: async () => notSupported(),
  stat: async () => notSupported(),
  readdir: async () => [],
};
export default {
  existsSync,
  readFileSync,
  writeFileSync,
  statSync,
  lstatSync,
  readdirSync,
  realpathSync,
  mkdirSync,
  watch,
  watchFile,
  unwatchFile,
  promises,
};
`

const OS_SHIM_SOURCE = `
export const EOL = '\\n';
export const platform = () => 'browser';
export const arch = () => 'x64';
export const type = () => 'Browser';
export const release = () => '0.0.0';
export const tmpdir = () => '/tmp';
export const homedir = () => '/';
export const cpus = () => [{ model: 'browser', speed: 0 }];
export const endianness = () => 'LE';
export default { EOL, platform, arch, type, release, tmpdir, homedir, cpus, endianness };
`

const MODULE_SHIM_SOURCE = `
export const builtinModules = [];
export const createRequire = () => () => { throw new Error('require is not available in browser playground'); };
export default { builtinModules, createRequire };
`

const CRYPTO_SHIM_SOURCE = `
export const createHash = () => ({
  update() { return this; },
  digest() { return '0000000000000000'; }
});
export default { createHash };
`

const EMPTY_SHIM_SOURCE = `export default {};`

const SHIM_MAP = new Map([
  ['path', PATH_SHIM_SOURCE],
  ['fs', FS_SHIM_SOURCE],
  ['fs/promises', `export const readFile = async () => { throw new Error('fs/promises is not available in browser playground'); }; export const stat = async () => { throw new Error('fs/promises is not available in browser playground'); }; export const readdir = async () => []; export default { readFile, stat, readdir };`],
  ['os', OS_SHIM_SOURCE],
  ['module', MODULE_SHIM_SOURCE],
  ['crypto', CRYPTO_SHIM_SOURCE],
  ['perf_hooks', `export const performance = globalThis.performance ?? { now: () => Date.now() }; export default { performance };`],
  ['inspector', EMPTY_SHIM_SOURCE],
  ['url', EMPTY_SHIM_SOURCE],
  ['util', `export const inspect = (v) => String(v); export const promisify = (fn) => fn; export default { inspect, promisify };`],
])

function createBrowserShimsPlugin() {
  return {
    name: 'testpulse-browser-shims',
    setup(build) {
      build.onResolve({ filter: /^(?:node:)?(path|fs|fs\/promises|os|module|crypto|perf_hooks|inspector|url|util)$/ }, args => {
        const clean = args.path.replace(/^node:/, '')
        return { path: clean, namespace: 'tp-browser-shim' }
      })
      build.onLoad({ filter: /.*/, namespace: 'tp-browser-shim' }, args => {
        const contents = SHIM_MAP.get(args.path) ?? EMPTY_SHIM_SOURCE
        return { contents, loader: 'js' }
      })
    }
  }
}

const PROCESS_BANNER = [
  'var process=globalThis.process||{env:{NODE_ENV:"production"},platform:"browser",version:"v20.0.0",versions:{node:"20.0.0"},argv:[],cwd:function(){return "/"},nextTick:function(fn){Promise.resolve().then(fn)}};',
  'var __filename=globalThis.__filename||"/playground/engine.js";',
  'var __dirname=globalThis.__dirname||"/playground";',
  'var setTimeout=globalThis.setTimeout?globalThis.setTimeout.bind(globalThis):function(){return 0};',
  'var clearTimeout=globalThis.clearTimeout?globalThis.clearTimeout.bind(globalThis):function(){};',
].join('')

async function main() {
  const esbuildPath = resolveEsbuildPath()
  const esbuild = await import(pathToFileURL(esbuildPath).href)

  const entryPoint = path.join(repoRoot, 'packages', 'cli', 'src', 'playground-engine.ts')
  const outDir = path.join(repoRoot, 'site', 'playground')
  const outfile = path.join(outDir, 'engine.js')
  mkdirSync(outDir, { recursive: true })

  await esbuild.build({
    entryPoints: [entryPoint],
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['es2020'],
    minify: true,
    legalComments: 'none',
    plugins: [createBrowserShimsPlugin()],
    define: {
      'process.env.NODE_ENV': '"production"',
    },
    banner: {
      js: PROCESS_BANNER,
    },
  })

  const emitted = readFileSync(outfile, 'utf-8')
  const evalMatch = /\beval\s*\(/.exec(emitted)
  if (evalMatch) {
    throw new Error(`Playground bundle contains forbidden eval( near offset ${evalMatch.index}`)
  }
  const newFnMatch = /\bnew\s+Function\s*\(/.exec(emitted)
  if (newFnMatch) {
    throw new Error(`Playground bundle contains forbidden new Function( near offset ${newFnMatch.index}`)
  }

  const sizeBytes = statSync(outfile).size
  const maxBytes = 10 * 1024 * 1024
  if (sizeBytes >= maxBytes) {
    throw new Error(`Playground bundle exceeds 10 MB limit (${sizeBytes} bytes)`)
  }

  console.log(`Built ${path.relative(repoRoot, outfile)} (${(sizeBytes / 1024).toFixed(1)} kB)`)
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
