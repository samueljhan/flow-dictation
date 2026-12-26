// Integration harness: the real server (server.js) against a throwaway
// Postgres, with both model providers replaced by recorders so every outbound
// payload can be inspected and no network is touched.
//
// Needs a disposable Postgres and psql on PATH. Point at it with
//   FD_TEST_PGPORT (required)  FD_TEST_PGHOST (localhost)  FD_TEST_PGUSER (fdtest)
// `npm run test:db` starts one, runs the suite, and stops it. Without
// FD_TEST_PGPORT the DB-backed tests SKIP — they never fall through to the
// database named in .env.
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const available = !!process.env.FD_TEST_PGPORT;
const skip = available ? false : 'no throwaway Postgres (set FD_TEST_PGPORT or run `npm run test:db`)';

// What a planted-identifier check looks for in outbound payloads
const flatten = v => (typeof v === 'string' ? v : JSON.stringify(v));

async function start({ env = {} } = {}) {
  const host = process.env.FD_TEST_PGHOST || 'localhost';
  const port = process.env.FD_TEST_PGPORT;
  const user = process.env.FD_TEST_PGUSER || 'fdtest';
  const dbName = 'fdtest_' + process.pid + '_' + crypto.randomBytes(3).toString('hex');
  const pgEnv = { ...process.env, PGHOST: host, PGPORT: port, PGUSER: user, PGPASSWORD: 'x' };
  execFileSync('psql', ['-q', '-d', 'postgres', '-c', `create database ${dbName}`], { env: pgEnv, stdio: 'pipe' });
  // The base schema (reports, shifts, …) is only in supabase.sql; the server's
  // ensure*() functions add the rest. One known ordering error in the file is
  // harmless (psql continues past it).
  execFileSync('psql', ['-q', '-d', dbName, '-f', path.join(ROOT, 'supabase.sql')], { env: pgEnv, stdio: 'pipe' });

  // Set BEFORE server.js loads: dotenv never overrides a variable that is
  // already defined, so nothing here can reach the database in .env.
  Object.assign(process.env, {
    FD_TEST: '1', NODE_ENV: 'test',
    INSTANCE_CONNECTION_NAME: '', PGHOST: host, PGPORT: String(port), PGUSER: user, PGPASSWORD: 'x', PGDATABASE: dbName,
    APP_USERNAME: 'tester', APP_PASSWORD: 'test-password', SESSION_SECRET: 'test-session-secret',
    ANTHROPIC_API_KEY: 'test-key-not-real', GOOGLE_CLOUD_PROJECT: 'test-project',
    IR_KEY: crypto.randomBytes(32).toString('base64'),
    JOB_SECRET: '', SCHEDULER_SERVICE_ACCOUNT: '', CHAT_SCRUB_ENABLED: '',
    ...env
  });
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k];

  // ---- Model recorders ----
  const scrub = require(path.join(ROOT, 'scrub.js'));
  const gemini = require(path.join(ROOT, 'gemini.js'));
  const Anthropic = require('@anthropic-ai/sdk');
  const calls = { gemini: [], claude: [], redact: [] };
  const model = {
    names: [],                 // what the redaction model pass "finds"
    redactFails: false,        // make the redaction model pass throw
    answer: () => 'ok',        // (payload) => text, for every non-redaction call
    claudeFails: false
  };
  const usage = { prompt_tokens: 1, cached_tokens: 0, cache_write_tokens: 0, output_tokens: 1, thought_tokens: 0, tool_prompt_tokens: 0 };
  gemini.generate = async opts => {
    const text = (opts.contents || []).map(c => (c.parts || []).map(p => p.text).join('')).join('\n');
    if (opts.responseSchema === scrub.SCRUB_SCHEMA) {
      calls.redact.push({ text });
      if (model.redactFails) throw new Error('redaction model pass unavailable (test)');
      return {
        text: JSON.stringify({ replacements: model.names.filter(n => text.includes(n)).map(n => ({ original: n, replacement: '[NAME]' })) }),
        usage, finishReason: 'STOP', served: opts.model
      };
    }
    const rec = { provider: 'gemini', model: opts.model, system: flatten(opts.system || ''), message: text };
    calls.gemini.push(rec);
    return { text: String(model.answer(rec)), usage, finishReason: 'STOP', served: opts.model };
  };
  // The Messages resource class, reached through an instance so this works
  // whatever the SDK exports it as
  const Messages = Object.getPrototypeOf(new Anthropic({ apiKey: 'test-key-not-real' }).messages);
  Messages.create = async function (req) {
    const rec = {
      provider: 'claude', model: req.model,
      system: (req.system || []).map(b => b.text).join('\n'),
      message: (req.messages || []).map(m => flatten(m.content)).join('\n')
    };
    calls.claude.push(rec);
    if (model.claudeFails) { const e = new Error('claude down (test)'); e.status = 500; throw e; }
    return {
      model: req.model, stop_reason: 'end_turn',
      content: [{ type: 'text', text: String(model.answer(rec)) }],
      usage: { input_tokens: 1, output_tokens: 1 }
    };
  };

  const server = require(path.join(ROOT, 'server.js'));
  await server.ensureSchemas();
  const listener = await new Promise(resolve => { const l = server.app.listen(0, '127.0.0.1', () => resolve(l)); });
  const base = `http://127.0.0.1:${listener.address().port}`;

  const login = await fetch(base + '/auth/password', {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'username=tester&password=test-password'
  });
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  if (!cookie) throw new Error('test login failed');

  // api('GET /path') or api('POST /path', body) → { status, body }
  async function api(spec, body, { auth = true } = {}) {
    const [method, url] = spec.split(' ');
    const res = await fetch(base + url, {
      method,
      headers: { 'content-type': 'application/json', ...(auth ? { cookie } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    let json = null;
    try { json = await res.json(); } catch { /* not JSON */ }
    return { status: res.status, body: json };
  }

  const db = require(path.join(ROOT, 'db.js'));
  // { table: rowcount } for every table whose name matches — the separation tests diff two of these
  async function counts(filter) {
    const tables = (await db.many(
      `select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by 1`))
      .map(r => r.table_name).filter(filter);
    const out = {};
    for (const t of tables) out[t] = (await db.one(`select count(*)::int as n from "${t}"`)).n;
    return out;
  }
  // Everything every model saw since `from` (an index snapshot from mark())
  const mark = () => ({ g: calls.gemini.length, c: calls.claude.length, r: calls.redact.length });
  const since = m => [...calls.gemini.slice(m.g), ...calls.claude.slice(m.c)];

  async function stop() {
    await new Promise(resolve => listener.close(resolve));
    await db.pool.end();
    try { execFileSync('psql', ['-q', '-d', 'postgres', '-c', `drop database if exists ${dbName} with (force)`], { env: pgEnv, stdio: 'pipe' }); } catch { /* leave it */ }
  }

  return { api, db, calls, model, mark, since, counts, stop, base, cookie };
}

module.exports = { start, skip, available };
