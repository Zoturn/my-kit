#!/usr/bin/env node
// kit-scout: an agent (headless `claude -p`, read-only) that looks at what happened in your projects recently and
// proposes changes to the my-kit setup itself: a new rule, skill, agent, hook or script, a stack, or a change to an existing one.
// Signals: recent daily digests (reviews + project proposals), docs-check notes, and rules/skills/agents that your
// projects added locally but the kit does not have yet.
// Output (local only): ~/.my-kit/kit-proposals/<date>.md and .json. Never edits the kit.
// Usage: node scripts/kit-scout.mjs [YYYY-MM-DD] [--if-due]   Env: KIT_SCOUT_DAYS (default 7), KIT_SCOUT_EVERY_DAYS (default 7), KIT_CLAUDE_CMD
// --if-due (used by the daily review): run only when the last run is at least KIT_SCOUT_EVERY_DAYS old. Without it, it always runs.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { configExists, loadConfig, scan } from '../lib/projects.mjs';

const kit = join(dirname(fileURLToPath(import.meta.url)), '..');
const root = process.env.KIT_HOME || join(homedir(), '.my-kit');
const day = process.argv.slice(2).find((a) => /^\d{4}-\d{2}-\d{2}$/.test(a)) || new Date().toISOString().slice(0, 10);
const days = Number(process.env.KIT_SCOUT_DAYS || 7);
const claudeCmd = process.env.KIT_CLAUDE_CMD || 'claude';
const outDir = join(root, 'kit-proposals');
const MAX_DIGESTS = 40000;

if (process.argv.includes('--if-due')) {
  const every = Number(process.env.KIT_SCOUT_EVERY_DAYS || 7);
  const last = (existsSync(outDir) ? readdirSync(outDir) : []).filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f)).sort().pop();
  if (last && (Date.parse(day) - Date.parse(last.slice(0, 10))) / 864e5 < every) {
    console.log(`kit-scout: last run ${last.slice(0, 10)}, next in ${Math.ceil(every - (Date.parse(day) - Date.parse(last.slice(0, 10))) / 864e5)} day(s).`);
    process.exit(0);
  }
}

const read = (f) => { try { return readFileSync(f, 'utf8'); } catch { return ''; } };
const ls = (d) => (existsSync(d) ? readdirSync(d) : []);
const descOf = (f) => {
  const t = read(f);
  const m = /^description:\s*(.+)$/m.exec(t);
  return (m ? m[1] : t.replace(/^---[\s\S]*?---\s*/, '').split('\n').find((l) => l.trim()) || '').slice(0, 160);
};

// 1. What the kit already contains.
const inventory = [];
const poolNames = new Set();
const addPool = (label, dir, kind) => {
  for (const n of ls(dir)) {
    const name = n.replace(/\.md$/, '');
    poolNames.add(`${kind}/${name}`);
    const f = kind === 'skills' ? join(dir, n, 'SKILL.md') : join(dir, n);
    inventory.push(`- ${label} ${kind}/${name}: ${descOf(f)}`);
  }
};
for (const scope of ['common', ...ls(join(kit, 'pool', 'stacks')).map((s) => `stacks/${s}`)]) {
  const base = join(kit, 'pool', scope);
  for (const kind of ['rules', 'agents', 'skills']) addPool(scope, join(base, kind), kind);
  for (const h of ls(join(base, 'hooks'))) inventory.push(`- ${scope} hooks/${h}`);
}
for (const kind of ['skills', 'agents']) {
  for (const n of ls(join(homedir(), '.claude', kind))) poolNames.add(`${kind}/${n.replace(/\.md$/, '')}`);
}

// 2. Recent digests (newest first), cut to a size budget.
const since = new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
const digestFiles = ls(join(root, 'digests')).filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f) && f.slice(0, 10) >= since).sort().reverse();
let digests = '';
for (const f of digestFiles) {
  const t = read(join(root, 'digests', f));
  if (/No LLM edits logged/.test(t) && t.length < 200) continue;
  if (digests.length + t.length > MAX_DIGESTS) { digests += `\n(older digests omitted for size)\n`; break; }
  digests += `\n===== digest ${f.slice(0, 10)} =====\n${t}`;
}

// 3. Docs-check notes and hook problems from the logs.
const notes = [];
const logs = join(root, 'logs');
for (const p of ls(logs)) {
  for (const name of ['docs-checks.jsonl']) {
    for (const l of read(join(logs, p, name)).split('\n').filter(Boolean)) {
      try { const e = JSON.parse(l); if ((e.ts || '').slice(0, 10) >= since) notes.push(`${e.ts.slice(0, 10)} ${p}: ${e.note}`); } catch { /* skip */ }
    }
  }
}

// 4. Rules, skills, agents and hooks that projects added themselves (candidates to move into the kit).
const local = [];
if (configExists()) {
  for (const r of loadConfig().roots || []) {
    if (!existsSync(r.path)) continue;
    const dirs = new Set();
    for (const d of scan(r.path).found) { dirs.add(d); dirs.add(dirname(d)); }
    for (const d of dirs) {
      const c = join(d, '.claude');
      if (!existsSync(c)) continue;
      for (const kind of ['rules', 'agents', 'skills']) {
        for (const n of ls(join(c, kind))) {
          const name = n.replace(/\.md$/, '');
          if (poolNames.has(`${kind}/${name}`)) continue;
          const f = kind === 'skills' ? join(c, kind, n, 'SKILL.md') : join(c, kind, n);
          local.push(`- [${r.sensitivity}] ${basename(d)} ${kind}/${name}: ${read(f).replace(/\s+/g, ' ').slice(0, 300)}`);
        }
      }
    }
  }
}

if (!digests.trim() && !notes.length && !local.length) {
  console.log('kit-scout: nothing to analyse (no digests, notes or local additions).');
  process.exit(0);
}

const prior = ls(outDir).filter((f) => f.endsWith('.md') && f !== `${day}.md`).sort().slice(-3).map((f) => read(join(outDir, f))).join('\n\n').slice(-8000);

const prompt = `You maintain "my-kit": a pool of Claude Code rules, skills, agents and hooks that is copied into every project of one developer.
Your job: decide what should be ADDED to or CHANGED in the kit so the work in his projects gets better. You are in the kit repository (read-only): read files here to check what already exists before proposing anything.

Evidence below: daily reviews of his projects (code review findings and per-project proposals), notes from commit-time docs checks, and rules/skills/agents his projects created locally that the kit does not have.

Rules:
- Propose a kit change only when the evidence shows a pattern: the same kind of finding, mistake, manual correction or local addition in 2 or more places or days, or one clearly generic and costly problem. Cite the evidence (dates, project names).
- For each proposal say WHICH form fits and why: rule (short standing instruction), skill (multi-step procedure used on demand), agent (isolated reviewer/worker with its own context), hook or script (must be enforced or automated, not left to the model), stack pool (rules for a technology), or a change to an existing kit file (name it).
- Include a ready-to-use draft: for a rule the text, for a skill the SKILL.md outline with its description line, for an agent its prompt, for a hook/script what it checks and when it runs.
- Do not propose what the kit already has (check the inventory and the files). Do not repeat earlier kit proposals listed below.
- Project-specific findings (one project's bug, its business rules) are NOT kit material: say nothing about them.
- Privacy: projects tagged NDA are under NDA. Everything in the proposal text and drafts must be abstract: no client or product names, no code, no file paths or domain details. Refer to them as "an NDA project". Public projects may be named.
- At most 5 proposals, most valuable first. Each: title; type; evidence; draft; effort (S/M/L); impact (low/medium/high). If there is nothing worth changing, write "No kit changes suggested."
- Do not change any files.
- Finish with one last line exactly: KIT-PROPOSALS: <n>

--- KIT INVENTORY ---
${inventory.join('\n')}

--- RULES/SKILLS/AGENTS ADDED LOCALLY BY PROJECTS (not in the kit) ---
${local.join('\n') || '(none)'}

--- DOCS-CHECK NOTES (last ${days} days) ---
${notes.slice(-60).join('\n') || '(none)'}

--- DAILY DIGESTS (last ${days} days, newest first) ---
${digests || '(none)'}

--- EARLIER KIT PROPOSALS (do not repeat) ---
${prior || '(none)'}
`;

const run = spawnSync(claudeCmd, ['-p', '--allowedTools', 'Read,Grep,Glob'], {
  cwd: kit, input: prompt, encoding: 'utf8', shell: process.platform === 'win32', timeout: 10 * 60 * 1000, maxBuffer: 16 * 1024 * 1024,
});
if (run.status !== 0) {
  console.error(`kit-scout failed (exit ${run.status}): ${(run.stderr || run.error?.message || '').slice(0, 300)}`);
  process.exit(0); // never break the daily review
}
const raw = run.stdout.trim();
const m = /^KIT-PROPOSALS:\s*(\d+)\s*$/im.exec(raw);
const text = raw.replace(/^KIT-PROPOSALS:.*$/gim, '').trim();
const count = m ? +m[1] : /no kit changes/i.test(text) ? 0 : null;
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, `${day}.md`), `# my-kit: suggested kit changes — ${day}\n\n${text}\n`);
writeFileSync(join(outDir, `${day}.json`), JSON.stringify({ day, count }, null, 2));
console.log(`kit-scout: ${count ?? '?'} suggestion(s) -> ${join(outDir, `${day}.md`)}`);
