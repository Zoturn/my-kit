// Shared project discovery for the kit scripts.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const MAX_DEPTH = 2;
const SKIP = new Set(['node_modules', 'dist', 'build', 'out', 'coverage']);

// Your project roots live OUTSIDE the repo (they are private): ~/.my-kit/projects.json. Create it with `node bin/kit-config.mjs`.
export const CONFIG_PATH = process.env.KIT_CONFIG || join(homedir(), '.my-kit', 'projects.json');
export const configExists = () => existsSync(CONFIG_PATH);

export function loadConfig() {
  if (!configExists()) {
    console.error(`my-kit: no project config at ${CONFIG_PATH}.\nRun: node ${join(here, '..', 'bin', 'kit-config.mjs')}`);
    process.exit(1);
  }
  return JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
}

export const readPkg = (dir) => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));

export function detectStacks(dir, pkg = readPkg(dir)) {
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const has = (...names) => names.some((n) => n in deps);
  const stacks = [];
  if (has('typescript') || existsSync(join(dir, 'tsconfig.json'))) stacks.push('typescript');
  if (has('react')) stacks.push('react');
  if (has('next')) stacks.push('nextjs');
  if (has('@nestjs/core')) stacks.push('nestjs');
  // An ORM alone says nothing about the database (Prisma and TypeORM also run on SQLite and MySQL):
  // only a Postgres driver or a Prisma schema whose datasource is PostgreSQL counts.
  if (has('pg', 'postgres') || prismaProvider(dir, pkg) === 'postgresql') stacks.push('postgres');
  if (existsSync(join(dir, 'openspec'))) stacks.push('openspec');
  return stacks;
}

// The datasource provider of the project's Prisma schema, or null when there is none.
// Looks where Prisma does: package.json "prisma.schema", prisma/schema.prisma, then a prisma/schema/ folder.
export function prismaProvider(dir, pkg = readPkg(dir)) {
  const candidates = [];
  if (pkg.prisma?.schema) candidates.push(join(dir, pkg.prisma.schema));
  candidates.push(join(dir, 'prisma', 'schema.prisma'), join(dir, 'prisma', 'schema'));
  for (const c of candidates) {
    if (!existsSync(c)) continue;
    const files = statSync(c).isDirectory()
      ? readdirSync(c).filter((f) => f.endsWith('.prisma')).map((f) => join(c, f))
      : [c];
    for (const f of files) {
      const m = /datasource\s+\w+\s*\{[^}]*?\bprovider\s*=\s*"(\w+)"/.exec(readFileSync(f, 'utf8'));
      if (m) return m[1] === 'postgres' ? 'postgresql' : m[1];
    }
  }
  return null;
}

// Folders with a package.json are projects; other folders are searched up to 2 levels deep.
export function scan(rootPath) {
  const found = [];
  const withoutPkg = [];
  const walk = (dir, depth) => {
    for (const name of readdirSync(dir)) {
      if (name.startsWith('.') || SKIP.has(name)) continue;
      const sub = join(dir, name);
      let isDir = false;
      try { isDir = statSync(sub).isDirectory(); } catch { /* unreadable entry */ }
      if (!isDir) continue;
      if (existsSync(join(sub, 'package.json'))) found.push(sub);
      else if (depth < MAX_DEPTH) walk(sub, depth + 1);
      else withoutPkg.push(sub);
    }
  };
  walk(rootPath, 1);
  return { found, withoutPkg };
}
