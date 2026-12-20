#!/usr/bin/env node
// kit-init: compose the pool (common + chosen stacks) into a project's .claude/ folder.
// Usage: node bin/kit-init.mjs <projectDir> --stacks typescript,react,nextjs [--personal] [--force]
//   --personal  leave tracked files alone: imports go to CLAUDE.local.md, hooks to .claude/settings.local.json,
//               and every file the kit adds is listed in .git/info/exclude so git never sees it.
//   --force     overwrite pool files that were edited locally.
// Safe to re-run. A project file that still holds a version the kit wrote (recorded in .claude/kit.json, or any
// version of that pool file in the kit's git history) is updated; a file edited locally is skipped and listed.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const POOL = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'pool');
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const target = resolve(args.find((a) => !a.startsWith('--') && args[args.indexOf(a) - 1] !== '--stacks') ?? '.');
const stacks = (opt('--stacks') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const force = flag('--force');
const personal = flag('--personal');
const posix = (p) => p.split(sep).join('/');

const available = readdirSync(join(POOL, 'stacks'));
const unknown = stacks.filter((s) => !available.includes(s));
if (unknown.length) {
  console.error(`Unknown stack(s): ${unknown.join(', ')}\nAvailable: ${available.join(', ')}`);
  process.exit(1);
}

const sources = [join(POOL, 'common'), ...stacks.map((s) => join(POOL, 'stacks', s))];
const claudeDir = join(target, '.claude');
const report = { added: [], updated: [], skipped: [] };
const pooled = []; // files in the project that came from the pool

const IGNORE = new Set(['node_modules', '.git']);
const KIT = resolve(POOL, '..');
const kitJsonPath = join(claudeDir, 'kit.json');
let prevKit = {};
try { prevKit = existsSync(kitJsonPath) ? JSON.parse(readFileSync(kitJsonPath, 'utf8')) : {}; } catch { /* unreadable: start fresh */ }
const recorded = prevKit.files ?? {}; // project path -> id of the content the kit last wrote there

// Git blob id of a file's bytes, and of the same bytes with CRLF turned into LF (a copy may have picked up CRLF).
const blobId = (buf) => createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
const idsOf = (buf) => [blobId(buf), blobId(Buffer.from(buf.toString('latin1').replace(/\r\n/g, '\n'), 'latin1'))];

// Every version each pool file ever had: the kit's git history, plus config/pool-legacy.json for versions older than the repo.
// Without git the history is empty and only the record in kit.json counts.
function poolHistory() {
  const hist = new Map();
  const add = (path, id) => {
    if (/^0+$/.test(id)) return;
    if (!hist.has(path)) hist.set(path, new Set());
    hist.get(path).add(id);
  };
  const log = spawnSync('git', ['-C', KIT, 'log', '--format=', '--raw', '--no-abbrev', '--no-renames', '--', 'pool'], { encoding: 'utf8' });
  for (const l of (log.stdout || '').split('\n')) {
    const m = /^:\d+ \d+ ([0-9a-f]{40}) ([0-9a-f]{40}) \w+\t(.+)$/.exec(l);
    if (m) { add(m[3], m[1]); add(m[3], m[2]); }
  }
  const legacyPath = join(KIT, 'config', 'pool-legacy.json');
  const legacy = existsSync(legacyPath) ? JSON.parse(readFileSync(legacyPath, 'utf8')) : {};
  for (const [path, ids] of Object.entries(legacy)) if (Array.isArray(ids)) for (const id of ids) add(path, id);
  return hist;
}
const history = poolHistory();

// True when the project file holds a version the kit wrote, so updating it loses no local edit.
function writtenByKit(s, current, rel) {
  const ids = idsOf(current);
  // realpath: a global skill may be a link into the pool (install-global.ps1 links pool/common/skills).
  const known = history.get(posix(relative(KIT, realpathSync(s)))) ?? new Set();
  return ids.some((id) => id === recorded[posix(rel)] || known.has(id));
}

// Copy one file into the project: add it, keep it if identical, update it if it holds an older kit version,
// or skip it when edited locally (unless --force).
function place(s, d) {
  mkdirSync(dirname(d), { recursive: true });
  const rel = relative(target, d);
  if (!existsSync(d)) {
    copyFileSync(s, d);
    report.added.push(rel);
    pooled.push(rel);
    return;
  }
  const current = readFileSync(d);
  if (readFileSync(s).equals(current)) {
    pooled.push(rel);
  } else if (force || writtenByKit(s, current, rel)) {
    copyFileSync(s, d);
    report.updated.push(rel);
    pooled.push(rel);
  } else {
    report.skipped.push(rel);
  }
}

function copyTree(src, dest) {
  for (const name of readdirSync(src)) {
    if (IGNORE.has(name)) continue;
    const s = join(src, name);
    if (statSync(s).isDirectory()) copyTree(s, join(dest, name));
    else place(s, join(dest, name));
  }
}

const skillsCfg = join(POOL, '..', 'config', 'skills.json');
const extCfg = existsSync(skillsCfg) ? JSON.parse(readFileSync(skillsCfg, 'utf8')) : {};
const expand = (p) => (p.startsWith('~') ? join(homedir(), p.slice(1)) : p);
const excluded = new Set(extCfg.exclude ?? []);

// Your own global skills and agents win over the kit's defaults of the same name.
const globalSkills = new Set();
const globalAgents = new Set();
for (const r of (extCfg.skillSources ?? []).map(expand).filter(existsSync)) {
  for (const n of readdirSync(r)) if (!excluded.has(n) && existsSync(join(r, n, 'SKILL.md'))) globalSkills.add(n);
}
for (const r of (extCfg.agentSources ?? []).map(expand).filter(existsSync)) {
  for (const n of readdirSync(r)) if (n.endsWith('.md') && !excluded.has(n.slice(0, -3))) globalAgents.add(n);
}

for (const src of sources) {
  for (const kind of ['rules', 'agents', 'skills', 'hooks']) {
    const dir = join(src, kind);
    if (!existsSync(dir)) continue;
    if (kind === 'skills') {
      for (const n of readdirSync(dir)) {
        if (!globalSkills.has(n) && statSync(join(dir, n)).isDirectory()) copyTree(join(dir, n), join(claudeDir, 'skills', n));
      }
    } else if (kind === 'agents') {
      for (const n of readdirSync(dir)) if (!globalAgents.has(n)) place(join(dir, n), join(claudeDir, 'agents', n));
    } else {
      copyTree(dir, join(claudeDir, kind));
    }
  }
}

// Global skills and agents (config/skills.json): every project carries its own copy in .claude/.
for (const srcRoot of (extCfg.skillSources ?? []).map(expand).filter(existsSync)) {
  for (const name of readdirSync(srcRoot)) {
    const s = join(srcRoot, name);
    if (excluded.has(name) || !statSync(s).isDirectory() || !existsSync(join(s, 'SKILL.md'))) continue;
    copyTree(s, join(claudeDir, 'skills', name));
  }
}
for (const srcRoot of (extCfg.agentSources ?? []).map(expand).filter(existsSync)) {
  for (const name of readdirSync(srcRoot)) {
    const s = join(srcRoot, name);
    if (name.endsWith('.md') && !excluded.has(name.slice(0, -3)) && statSync(s).isFile()) place(s, join(claudeDir, 'agents', name));
  }
}

// Import block listing every rule file: CLAUDE.md normally, CLAUDE.local.md in personal mode.
// Rules with `paths:` frontmatter are left out: an @import loads them always, while Claude Code loads
// .claude/rules/ itself and applies them only to matching files.
const rulesDir = join(claudeDir, 'rules');
const pathScoped = (f) => {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(readFileSync(join(rulesDir, f), 'utf8'));
  return !!front && /^paths\s*:/m.test(front[1]);
};
const rules = existsSync(rulesDir)
  ? readdirSync(rulesDir).filter((f) => f.endsWith('.md') && !pathScoped(f)).sort()
  : [];
const START = '<!-- my-kit:start -->';
const END = '<!-- my-kit:end -->';
const block = `${START}\n${rules.map((r) => `@.claude/rules/${r}`).join('\n')}\n${END}`;
const mdPath = join(target, personal ? 'CLAUDE.local.md' : 'CLAUDE.md');
let md = existsSync(mdPath) ? readFileSync(mdPath, 'utf8') : personal ? '# Personal notes (my-kit)\n' : '# Project\n';
md = md.includes(START)
  ? md.replace(new RegExp(`${START}[\\s\\S]*?${END}`), block)
  : `${md.trimEnd()}\n\n${block}\n`;
writeFileSync(mdPath, md);

// Hooks from the manifest, without duplicates: settings.json normally, settings.local.json in personal mode.
const manifest = JSON.parse(readFileSync(join(POOL, 'manifest.json'), 'utf8'));
const settingsPath = join(claudeDir, personal ? 'settings.local.json' : 'settings.json');
const settings = existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, 'utf8')) : {};
settings.hooks ??= {};
for (const h of manifest.hooks) {
  const command = `node "$CLAUDE_PROJECT_DIR/.claude/hooks/${h.script}"${h.args ? ' ' + h.args : ''}`;
  const groups = (settings.hooks[h.event] ??= []);
  const exists = groups.some((g) => g.hooks?.some((x) => x.command === command));
  if (!exists) groups.push({ matcher: h.matcher, hooks: [{ type: 'command', command, ...(h.timeout ? { timeout: h.timeout } : {}) }] });
}
for (const [k, v] of Object.entries(manifest.settings ?? {})) if (!(k in settings)) settings[k] = v;
settings.env ??= {};
for (const [k, v] of Object.entries(manifest.env ?? {})) if (!(k in settings.env)) settings.env[k] = v;
mkdirSync(claudeDir, { recursive: true });
writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
// Record what the kit wrote, so the next run can tell an older kit version from a local edit.
const files = { ...recorded };
for (const rel of pooled) files[posix(rel)] = blobId(readFileSync(join(target, rel)));
writeFileSync(kitJsonPath, JSON.stringify({ stacks, personal, files }, null, 2) + '\n');

// Personal mode: keep everything the kit added out of git, without touching the repo's .gitignore.
function gitInfoDir(dir) {
  const g = join(dir, '.git');
  if (!existsSync(g)) return null;
  if (statSync(g).isDirectory()) return join(g, 'info');
  const m = /gitdir:\s*(.+)/.exec(readFileSync(g, 'utf8'));
  if (!m) return null;
  const gd = resolve(dir, m[1].trim());
  const cd = join(gd, 'commondir');
  return join(existsSync(cd) ? resolve(gd, readFileSync(cd, 'utf8').trim()) : gd, 'info');
}

// The git repo may sit above the project (workspace or monorepo): walk up to find it.
function findRepoRoot(dir) {
  let cur = dir;
  for (;;) {
    if (existsSync(join(cur, ".git"))) return cur;
    const up = dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
}

let excludeNote = '';
if (personal) {
  const repoRoot = findRepoRoot(target);
  const info = repoRoot ? gitInfoDir(repoRoot) : null;
  const prefix = repoRoot ? posix(relative(repoRoot, target)) : '';
  if (!info) {
    excludeNote = 'WARNING: not a git repo, so nothing was added to the git exclude list.';
  } else {
    mkdirSync(info, { recursive: true });
    const file = join(info, 'exclude');
    const S = '# my-kit:start';
    const E = '# my-kit:end';
    const own = ['CLAUDE.local.md', '.claude/settings.local.json', '.claude/kit.json', ...pooled.map(posix)].map((p) => (prefix ? `${prefix}/${p}` : p));
    let cur = existsSync(file) ? readFileSync(file, 'utf8') : '';
    const re = new RegExp(`${S}[\\s\\S]*?${E}\\n?`);
    const prev = (re.exec(cur)?.[0] ?? '').split('\n').filter((l) => l && !l.startsWith('#'));
    const all = [...new Set([...prev, ...own])].sort();
    const blk = `${S}\n${all.join('\n')}\n${E}\n`;
    cur = re.test(cur) ? cur.replace(re, blk) : (cur && !cur.endsWith('\n') ? cur + '\n' : cur) + blk;
    writeFileSync(file, cur);
    excludeNote = `git: ${all.length} kit file(s) excluded via .git/info/exclude`;
  }
}

console.log(`kit-init${personal ? ' (personal)' : ''} → ${target}\nstacks: common${stacks.length ? ', ' + stacks.join(', ') : ''}`);
for (const [k, v] of Object.entries(report)) if (v.length) console.log(`${k}:\n  ${v.join('\n  ')}`);
if (excludeNote) console.log(excludeNote);
if (report.skipped.length) console.log('(skipped files were edited locally; use --force to overwrite them)');
