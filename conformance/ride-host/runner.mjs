// The check runner, in the row format of sophia-mcp's conformance (suite, check, PASS/FAIL/ERROR/skip, ms,
// reason; a --json file of one record per line). A check returns (pass, optionally with a note), throws Fail
// (red: the host breaks the contract), throws Skip (not run, and why), or throws anything else (a harness
// error, also red, shown as such so it is never mistaken for a defect of the host).
export class Fail extends Error {}
export class Skip extends Error {}
export const fail = (reason) => { throw new Fail(reason); };
export const skip = (reason) => { throw new Skip(reason); };
export const ensure = (cond, reason) => { if (!cond) throw new Fail(typeof reason === 'function' ? reason() : reason); };

const oneLine = (s) => String(s).replace(/\s+/g, ' ').trim().slice(0, 400);

export class Suite {
  constructor(name) { this.name = name; this.records = []; }

  async check(check, body) {
    const t0 = performance.now();
    let result = 'pass', reason = '';
    try {
      const note = await body();
      if (typeof note === 'string') reason = note;
    } catch (e) {
      if (e instanceof Skip) { result = 'skip'; reason = e.message; }
      else if (e instanceof Fail) { result = 'fail'; reason = e.message; }
      else { result = 'error'; reason = 'harness: ' + (e?.message || e); }
    }
    const rec = { suite: this.name, check, result, ms: Math.round(performance.now() - t0), reason: oneLine(reason) };
    this.records.push(rec);
    return rec;
  }
}

/** Tiny argv parser: --key value, --flag (true). */
export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const k = a.slice(2);
    if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) out[k] = argv[++i]; else out[k] = true;
  }
  return out;
}

const mark = { pass: 'PASS', fail: 'FAIL', error: 'ERROR', skip: 'skip' };

/** The compact matrix and a summary line. */
export function printMatrix(records, out = process.stdout) {
  const w1 = Math.max(5, ...records.map((r) => r.suite.length));
  const w2 = Math.max(5, ...records.map((r) => r.check.length));
  out.write(`${'suite'.padEnd(w1)}  ${'check'.padEnd(w2)}  result  ${'ms'.padStart(6)}  reason\n`);
  for (const r of records) {
    out.write(`${r.suite.padEnd(w1)}  ${r.check.padEnd(w2)}  ${mark[r.result].padEnd(6)}  ${String(r.ms).padStart(6)}  ${r.reason}\n`);
  }
  const n = (k) => records.filter((r) => r.result === k).length;
  out.write(`\n${records.length} checks: ${n('pass')} pass, ${n('fail')} fail, ${n('error')} harness error, ${n('skip')} skip\n`);
}

export const isRed = (r) => r.result === 'fail' || r.result === 'error';
