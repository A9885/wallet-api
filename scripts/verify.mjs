// Handoff gate: node scripts/verify.mjs [--role <role>] [--base <ref>]. Exit 0 only if every check passes.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BASELINE_FILE = 'logs/test-baseline.txt';
const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{16,}/,
  /BEGIN (?:[A-Z]+ )?PRIVATE KEY/,
  /api_key\s*=\s*\S+/i,
];
const SECRET_SKIP = /(^|\/)(package-lock\.json|node_modules\/)|\.(png|jpe?g|gif|ico|woff2?|db)$/;

export const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

/** Parses vitest's "Tests  1 failed | 89 passed (90)" line. Returns null if absent. */
export function parseTotals(output) {
  const line = stripAnsi(output).split('\n').find((l) => /^\s*Tests\s/.test(l));
  if (!line) return null;
  const num = (word) => Number(line.match(new RegExp(`(\\d+) ${word}`))?.[1] ?? 0);
  return { passed: num('passed'), failed: num('failed') };
}

/** Fails on any failure, or a passed count below the baseline. */
export function checkTotals(totals, baseline) {
  if (!totals) return { ok: false, msg: 'could not read test totals' };
  if (totals.failed > 0) return { ok: false, msg: `${totals.failed} failed` };
  if (totals.passed < baseline) return { ok: false, msg: `${totals.passed} passed, below baseline ${baseline}` };
  return { ok: true, msg: `${totals.passed} passed (baseline ${baseline})` };
}

const owns = (entry, file) => (entry.endsWith('/') ? file.startsWith(entry) : file === entry);

/** Files the role may not touch. Throws on an unknown role. */
export function outsideScope(files, role, map) {
  const allowed = map.roles[role];
  if (!allowed) throw new Error(`unknown role "${role}"`);
  return files.filter((f) => ![...allowed, ...map.always].some((e) => owns(e, f)));
}

export function forbiddenTracked(files) {
  return files.filter((f) => {
    const base = f.split('/').pop();
    return /\.db(-wal|-shm)?$/.test(base) || base === '.env' || (base.startsWith('.env.') && base !== '.env.example');
  });
}

export function findSecrets(text) {
  return SECRET_PATTERNS.filter((re) => re.test(text)).map(String);
}

const sh = (cmd, args) => spawnSync(cmd, args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const lines = (r) => r.stdout.split('\n').filter(Boolean);

function checks(role, base = 'main') {
  const results = [];
  const add = (name, ok, msg = '') => {
    results.push({ name, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${msg ? ` — ${msg}` : ''}`);
    return ok;
  };

  // 1. typecheck
  const tc = sh('npm', ['run', 'typecheck']);
  if (!add('typecheck', tc.status === 0)) console.log((tc.stdout + tc.stderr).trim());

  // 2. tests + baseline
  const baseline = existsSync(ROOT + BASELINE_FILE) ? Number(readFileSync(ROOT + BASELINE_FILE, 'utf8').trim()) || 0 : 0;
  const tr = sh('npm', ['test']);
  const out = tr.stdout + tr.stderr;
  const totals = parseTotals(out);
  const t = checkTotals(totals, baseline);
  if (!add('tests', t.ok && tr.status === 0, t.msg)) console.log(stripAnsi(out).trim().split('\n').slice(-25).join('\n'));

  // 3. scope
  if (role) {
    try {
      const map = JSON.parse(readFileSync(ROOT + 'scripts/ownership.json', 'utf8'));
      const changed = [
        ...lines(sh('git', ['diff', '--name-only', base])),
        ...lines(sh('git', ['ls-files', '--others', '--exclude-standard'])),
      ].filter((f) => !f.startsWith('node_modules/'));
      const bad = outsideScope([...new Set(changed)], role, map);
      add(`scope (${role})`, bad.length === 0, bad.join(', '));
    } catch (e) {
      add(`scope (${role})`, false, e.message);
    }
  } else {
    console.log('SKIP  scope — no --role given');
  }

  // 4. forbidden tracked files, 5. secrets
  const tracked = lines(sh('git', ['ls-files']));
  const forbidden = forbiddenTracked(tracked);
  add('no tracked db/.env files', forbidden.length === 0, forbidden.join(', '));
  const leaks = [];
  for (const f of tracked) {
    if (SECRET_SKIP.test(f) || !existsSync(ROOT + f)) continue;
    const hit = findSecrets(readFileSync(ROOT + f, 'utf8'));
    if (hit.length) leaks.push(`${f} ${hit.join(' ')}`);
  }
  add('no secret patterns', leaks.length === 0, leaks.join('; '));

  return { results, totals, baseline };
}

function main() {
  const i = process.argv.indexOf('--role');
  const role = i > -1 ? process.argv[i + 1] : undefined;
  if (i > -1 && !role) {
    console.log('FAIL  --role needs a value');
    process.exit(1);
  }
  const b = process.argv.indexOf('--base');
  const { results, totals, baseline } = checks(role, b > -1 ? process.argv[b + 1] : 'main');
  const ok = results.every((r) => r.ok);
  if (ok && totals.passed > baseline) writeFileSync(ROOT + BASELINE_FILE, `${totals.passed}\n`);
  console.log(ok ? 'VERIFY PASS' : `VERIFY FAIL: ${results.filter((r) => !r.ok).map((r) => r.name).join(', ')}`);
  process.exit(ok ? 0 : 1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
