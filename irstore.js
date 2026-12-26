// IR workspace: everything that can be tested without a server or a database.
//
// STORAGE MODEL (see ensureIrSchema in server.js)
//   - ir_patients holds ONE raw copy of the identifiers, as an AES-256-GCM
//     blob (ident_ct/iv/tag): {name:{last,first}, mrn, dob, sex, accession}.
//   - Every free-text column holds TOKEN-FORM text — exactly what the
//     request-time redaction (scrub.js, via redactReversible) produced — and
//     the row carries the token → original map it needs, encrypted the same
//     way (map_ct/iv/tag). Display = decrypt the map, restoreRedaction.
//     A map that cannot be decrypted, or is gone, means the tokens are shown
//     as they are: nothing throws, nothing blanks.
//   - "De-identify this patient" nulls the identifier blob and every map on
//     that patient's rows. What is left is token-form text with nothing to
//     turn it back.
//   - No patient table holds a full date or timestamp in plaintext, only a
//     month. The consult date is in the identifier blob; case dates and row
//     timestamps are in the row's encrypted blob beside the map.
//   - mrn_hash / name_hash are HMAC-SHA256(IR_KEY, normalized value): a pasted
//     MRN finds its patient without decrypting any row.
//
// TOKENS are the existing ones ([NAME_1], [DATE_2], …). A patient keeps one
// cumulative map, and each redaction for that patient CONTINUES from it
// (scrub.newRedaction(seed)), so the same identifier keeps the same token
// across that patient's rows. Text from another row or another patient joins
// a request by being REBASED through its own map onto the request's
// redaction state — never by trusting that two rows number their tokens alike.
//
// Nothing here logs. Counts by type only is the rule for callers.

const crypto = require('crypto');
const scrub = require('./scrub');
const ir = require('./ir');

// ============ Key and encryption ============

const KEY_VERSION = 1;
function parseKey(b64) {
  if (typeof b64 !== 'string' || !b64.trim()) return null;
  try {
    const k = Buffer.from(b64.trim(), 'base64');
    return k.length === 32 ? k : null;
  } catch { return null; }
}
let KEY = parseKey(process.env.IR_KEY);
const configured = () => !!KEY;
// For tests and key rotation tooling; the server reads IR_KEY once at load.
function setKey(b64) { KEY = parseKey(b64); return !!KEY; }

// value (any JSON) → { ct, iv, tag } Buffers. Nothing is prefixed to the
// ciphertext; key_version on the row covers rotation.
function encryptJson(value) {
  if (!KEY) throw new Error('IR storage key not configured');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return { ct, iv, tag: cipher.getAuthTag() };
}
// → the value, or null when anything is missing, wrong, or tampered with.
// Never throws: a row whose key is gone renders its tokens as they are.
function decryptJson(ct, iv, tag) {
  if (!KEY || !ct || !iv || !tag) return null;
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', KEY, iv);
    d.setAuthTag(tag);
    return JSON.parse(Buffer.concat([d.update(ct), d.final()]).toString('utf8'));
  } catch { return null; }
}
const hmac = value => crypto.createHmac('sha256', KEY).update(String(value)).digest('hex');
const normMrn = v => String(v || '').replace(/\D/g, '');
const normName = v => String(v || '').toLowerCase().replace(/[^a-z]/g, '');
const mrnHash = v => (normMrn(v) ? hmac(normMrn(v)) : null);
const nameHash = last => (normName(last) ? hmac(normName(last)) : null);

// A row's encrypted blob, as the three columns ready for SQL parameters:
// { m: token map, at?: ISO instant the row was written, date?: 'MM/DD/YYYY' }.
// `at` and `date` ride here because no patient table holds a full date in
// plaintext — only a month.
function sealMap(map, extra) {
  const e = encryptJson({ m: map || {}, ...(extra || {}) });
  return [e.ct, e.iv, e.tag];
}
const openBlob = row => (row ? decryptJson(row.map_ct, row.map_iv, row.map_tag) : null);
const openMap = row => { const b = openBlob(row); return b && b.m && typeof b.m === 'object' ? b.m : null; };
// { at, date } of a row, or {} when the blob is gone or unreadable
const openExtra = row => { const b = openBlob(row); return b ? { at: b.at || null, date: b.date || null } : {}; };
// A timestamp on its own (rows with no map): at_ct / at_iv / at_tag
function sealAt(at) {
  const e = encryptJson({ at });
  return [e.ct, e.iv, e.tag];
}
const openAt = row => { const b = row ? decryptJson(row.at_ct, row.at_iv, row.at_tag) : null; return (b && b.at) || null; };
const nowIso = () => new Date().toISOString();

// ============ Tokens ============

const TOKEN = () => new RegExp(scrub.TOKEN_RE.source, 'g');
const stemOf = token => /^\[([A-Z]+)_\d+\]$/.exec(token)[1];

// Token-form text → the same text in ANOTHER redaction's token space. Each
// token is looked up in the map it was written under and re-issued by
// `state` (same original → same token there). A token with no entry — the
// row was de-identified, or the model invented it — becomes a bare
// placeholder ([NAME]) so it can never be mistaken for one of `state`'s.
function rebase(text, map, state) {
  if (typeof text !== 'string' || !text) return text;
  return text.replace(TOKEN(), t =>
    (map && typeof map[t] === 'string') ? scrub.tokenFor(state, stemOf(t), map[t]) : `[${stemOf(t)}]`);
}
// Only the entries a text actually uses — what gets sealed beside a row
function pruneMap(texts, map) {
  const out = {};
  for (const text of [].concat(texts)) {
    for (const t of String(text || '').match(TOKEN()) || []) if (map && t in map) out[t] = map[t];
  }
  return out;
}
const restore = (text, map) => (typeof text === 'string' && map ? scrub.restoreRedaction(text, map) : text);
// { NAME: 2, DATE: 3 } — occurrences by token type; safe to log and to store
function tokenCounts(text) {
  const counts = {};
  for (const t of String(text || '').match(TOKEN()) || []) counts[stemOf(t)] = (counts[stemOf(t)] || 0) + 1;
  return counts;
}
// Restored text → token form again, using a map that already knows its
// identifiers (a generated note comes back from ir.finalize restored).
// Longest original first; existing tokens are left alone. Exact inverse of
// restore for every identifier in the map.
function retoken(text, map) {
  if (typeof text !== 'string' || !text || !map) return text;
  const byOriginal = new Map();
  for (const [token, original] of Object.entries(map)) {
    if (typeof original === 'string' && original.length >= 2 && !byOriginal.has(original)) byOriginal.set(original, token);
  }
  if (!byOriginal.size) return text;
  const originals = [...byOriginal.keys()].sort((a, b) => b.length - a.length);
  const re = new RegExp(originals.map(o => o.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
  return text.split(new RegExp(`(${scrub.TOKEN_RE.source})`)).map((part, i) =>
    (i % 2 ? part : part.replace(re, m => byOriginal.get(m)))).join('');
}
// Fail-closed token form for text whose redaction could not be verified
// (the model pass was down): the whole value becomes ONE token. Lossless on
// screen, nothing readable at rest, and it de-identifies to nothing.
const wholeToken = (text, state) => (typeof text === 'string' && text ? scrub.tokenFor(state, 'ID', text) : text);

// Every string leaf of a JSON value through fn (sync). Arrays and objects are rebuilt.
function mapStrings(value, fn) {
  if (typeof value === 'string') return fn(value);
  if (Array.isArray(value)) return value.map(v => mapStrings(v, fn));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapStrings(v, fn)]));
  return value;
}

// ============ Dates ============
// The client says what "today" is (the server runs in UTC; the shift logic is
// client-side for the same reason). Dates reach a model only as tokens or as
// day offsets from today.

const DAY_MS = 86400000;
const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const WEEKDAY = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const pad = n => String(n).padStart(2, '0');
const utc = key => new Date(key + 'T00:00:00Z');
// 'YYYY-MM-DD' from the client, or the server's date when it is missing/bad
function todayKey(input) {
  if (typeof input === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input) && !Number.isNaN(utc(input).getTime())) return input;
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
const usDate = key => (key ? `${key.slice(5, 7)}/${key.slice(8, 10)}/${key.slice(0, 4)}` : '');
// The only date precision kept in plaintext: 'YYYY-MM' from a 'YYYY-MM-DD' key; shown as MM/YYYY
const monthOf = key => String(key || '').slice(0, 7);
const monthLabel = month => (month ? `${month.slice(5, 7)}/${month.slice(0, 4)}` : '');
const addDays = (key, n) => new Date(utc(key).getTime() + n * DAY_MS).toISOString().slice(0, 10);
// Days from today to a date in any shape the redaction tokenizes; null when it is not a full date
function dayOffset(dateText, today) {
  const key = ir.dateKey(dateText);
  return key ? Math.round((utc(key) - utc(today)) / DAY_MS) : null;
}
const offsetLabel = (n, today) => `D${n >= 0 ? '+' : ''}${n} (${WD[utc(addDays(today, n)).getUTCDay()]})`;
// "D+3" in a model's answer → "Tue 12/29/2026" for the resident. `asDate`
// lets the caller turn the date into a token instead, for the stored copy —
// an offset is only true on the day it was written.
const expandOffsets = (text, today, asDate = d => d) => String(text || '').replace(/\bD([+-]\d{1,4})\b(?:\s*\((?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)\))?/g,
  (m, n) => { const key = addDays(today, Number(n)); return `${WD[utc(key).getUTCDay()]} ${asDate(usDate(key))}`; });
// The date a typed plan means: a full date, "3/14", "tomorrow", "Tuesday" → MM/DD/YYYY ('' when none)
function resolvePlanDate(text, today) {
  const t = String(text || '').trim();
  if (!t) return '';
  let m = /\b(\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|\d{4}-\d{2}-\d{2})\b/.exec(t);
  const full = ir.dateKey(t) || (m && ir.dateKey(m[1]));
  if (full) return usDate(full);
  m = /\b(\d{1,2})\/(\d{1,2})\b(?!\/)/.exec(t);
  if (m && +m[1] >= 1 && +m[1] <= 12 && +m[2] >= 1 && +m[2] <= 31) {
    const y = Number(today.slice(0, 4));
    let key = `${y}-${pad(+m[1])}-${pad(+m[2])}`;
    if ((utc(key) - utc(today)) / DAY_MS < -30) key = `${y + 1}${key.slice(4)}`;
    return usDate(key);
  }
  m = /^D([+-]\d{1,3})$/i.exec(t);
  if (m) return usDate(addDays(today, Number(m[1])));
  if (/\btomorrow\b/i.test(t)) return usDate(addDays(today, 1));
  if (/\b(today|tonight|this (morning|afternoon|evening))\b/i.test(t)) return usDate(today);
  m = /\b(sun|mon|tue|wed|thu|fri|sat)[a-z]*\b/i.exec(t);
  if (m) {
    const want = WD.findIndex(d => d.toLowerCase() === m[1].toLowerCase());
    const now = utc(today).getUTCDay();
    return usDate(addDays(today, ((want - now + 7) % 7) || 7));
  }
  return '';
}
// "[DATE_2] is D+3 (Tue)" for every full-date token in a redaction's map —
// computed here from the originals, so only the offsets leave
function dateKeyLines(map, today) {
  const lines = [];
  for (const [token, value] of Object.entries(map || {})) {
    if (!token.startsWith('[DATE_')) continue;
    const n = dayOffset(value, today);
    if (n !== null && Math.abs(n) < 3660) lines.push(`${token} is ${offsetLabel(n, today)}`);
  }
  return lines;
}

// ============ Plan, statuses, procedures ============

// In display order: green, yellow, white, red, gray. 'indeterminate' is where
// a newly filed patient starts: not sure yet what IR is doing.
const STATUSES = ['ready', 'pending', 'indeterminate', 'deferred', 'signed_off'];
const STATUS_LABEL = { ready: 'Ready', pending: 'Pending', indeterminate: 'Indeterminate', deferred: 'Deferred', signed_off: 'Signed off' };
// Carried to the next shift unless unticked; deferred and signed off are offered unticked
const CARRY_DEFAULT = ['ready', 'pending', 'indeterminate'];
const SEDATIONS = ['Local only', 'Minimal', 'Moderate', 'Anesthesia'];
const ROLES = ['Primary operator', 'First assistant', 'Observer'];
// The six outputs, in tab order: [template key, tab label]
const OUTPUTS = [['consult', 'Consult note'], ['progress', 'Progress note'], ['blurb', 'Brief summary'],
  ['consent', 'Consent'], ['brief_op', 'Brief op note'], ['message', 'Team message']];
const OUTPUT_KEYS = OUTPUTS.map(o => o[0]);
const SLOT_KEYS = ir.SLOTS.map(s => s.key);
const SLOT_LABEL = Object.fromEntries(ir.SLOTS.map(s => [s.key, s.label]));

const TBD_PROC = {
  key: null, name: '***', short_name: 'procedure not set', bleeding_risk: null, suggested_cpt: '', default_sedation: 'Moderate',
  abx: { k: 'na', agent: '', note: '' }, consent: {}, brief_op: {}, custom: false
};
const procActive = p => p.status === 'ready' || p.status === 'pending';
const lc = s => (s ? s.charAt(0).toLowerCase() + s.slice(1) : s);
const dot = s => (/[.!?]$/.test(s) ? s : s + '.');
const v = x => ((x === 0 || x) ? String(x) : '***');
const emptyFacts = () => ({
  age: '', sex: '', loc: '', service: '', reason: '', cc: '', hpi: '', ask: '', hx: '', dx: '', assessment: '',
  vitals: {}, exam: {}, labs: {}, imaging: [], meds: [], capacity: 'unclear',
  contact: { name: '', rel: '', phone: '' }, flags: [], conflicts: [], plan: { date: '', comment: '' }
});
function normFacts(f) {
  const base = emptyFacts();
  const out = { ...base, ...(f && typeof f === 'object' ? f : {}) };
  for (const k of ['vitals', 'exam', 'labs', 'contact', 'plan']) out[k] = { ...base[k], ...(out[k] && typeof out[k] === 'object' ? out[k] : {}) };
  for (const k of ['imaging', 'meds', 'flags', 'conflicts']) if (!Array.isArray(out[k])) out[k] = [];
  return out;
}

// A new custom procedure: a name and nothing else. Bleeding risk, antibiotic
// and consent wording stay unset until the resident sets them.
function customProcedure(name, existingKeys) {
  const clean = String(name || '').trim().replace(/\s+/g, ' ').slice(0, 120);
  let base = 'x_' + clean.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
  if (base === 'x_') base = 'x_procedure';
  let key = base, i = 2;
  while (existingKeys.includes(key)) key = `${base}_${i++}`;
  return { key, name: clean, short_name: clean, bleeding_risk: null, suggested_cpt: '', default_sedation: 'Moderate',
    abx: {}, consent: {}, brief_op: {}, custom: true, use_count: 0 };
}
// Suggestions for the type-ahead: most used first, then by short name; typing filters on either name
function rankProcedures(procedures, query) {
  const t = String(query || '').trim().toLowerCase();
  return procedures
    .filter(x => !t || x.short_name.toLowerCase().includes(t) || x.name.toLowerCase().includes(t))
    .sort((a, b) => (b.use_count || 0) - (a.use_count || 0) || a.short_name.localeCompare(b.short_name));
}
const findProcedure = (procedures, text) => {
  const t = String(text || '').trim().toLowerCase();
  return t ? procedures.find(x => x.key === t || x.name.toLowerCase() === t || x.short_name.toLowerCase() === t) || null : null;
};

// ============ Built-in rules (ir_reference + ir_procedures) ============
// ref: { bleeding, antibiotics, fasting } — the `body` of each ir_reference row.
// p:   { status, outpatient, sedation, attending, consented, facts } — facts in
//      whatever token space the caller is working in; these only assemble text.

const holdOf = (ref, med) => (((ref.bleeding || {}).holds_before_high_risk || {})[med] || {}).hold || '***';
const restartOf = (ref, med) => (((ref.bleeding || {}).holds_before_high_risk || {})[med] || {}).restart || '***';
function consentWho(f) {
  if (f.capacity === 'yes') return 'patient';
  if (f.capacity === 'no' && f.contact.name) return `the patient's ${f.contact.rel || 'surrogate'}, ${f.contact.name}${f.contact.phone ? ` (${f.contact.phone})` : ''}`;
  return '***';
}
function holdLines(p, proc, ref) {
  const meds = p.facts.meds;
  if (!meds.length || !proc.bleeding_risk) return [];
  if (proc.bleeding_risk === 'low') return [`Low bleeding risk procedure. No need to hold ${meds.join(' or ')}.`];
  return meds.map(m => `Hold ${m} for ${holdOf(ref, m)} prior to the procedure.`);
}
function abxLine(proc) {
  const a = proc.abx || {};
  if (a.k === 'yes') return `Antibiotic prophylaxis with ${a.agent} within 1 hour before the procedure.`;
  if (a.k === 'cond' && a.agent) return `Antibiotic prophylaxis (${a.agent}) only if it applies: ${a.note}`;
  return '';
}
// The plan bullets of a note, from status + procedure + rules
function planLines(p, proc, ref) {
  const f = p.facts, L = [], hi = (ref.bleeding || {}).high || {};
  const nm = lc(proc.name), extra = String(f.plan.comment || '').trim();
  if (procActive(p)) {
    L.push(p.status === 'ready' ? `Will plan for ${nm} on ${v(f.plan.date)}.` : `Will plan for ${nm}, date pending IR suite availability.`);
    L.push(p.sedation === 'Local only' ? 'Procedure to be done with local anesthetic only. No NPO requirement.'
      : `NPO at midnight prior to the procedure${p.status === 'pending' ? ' once scheduled' : ''}.`);
    if (proc.bleeding_risk === 'high') L.push(`CBC and PT/INR prior to the procedure. Goal INR ${v(hi.inr)} or less, platelets ${v(hi.plt)},000 or greater.`);
    L.push(...holdLines(p, proc, ref));
    const ab = abxLine(proc); if (ab) L.push(ab);
    L.push(p.consented ? `Consent obtained from ${consentWho(f)}.` : `Consent to be obtained from ${consentWho(f)}.`);
    if (extra) L.push(dot(extra));
    L.push('Will continue to follow.');
  } else if (p.status === 'indeterminate') {
    L.push(proc.key || proc.custom ? `IR plan not yet determined; ${nm} is under consideration.` : 'IR plan not yet determined.');
    if (extra) L.push(dot(extra));
    L.push('Will continue to follow.');
  } else if (p.status === 'deferred') {
    L.push(`No ${nm} at this time${extra ? ', ' + extra.replace(/[.]$/, '') : ''}.`);
    L.push(`Please re-contact IR for ${(proc.brief_op || {}).recontact_for || 'any change in clinical status'}.`);
    L.push('Will continue to follow.');
  } else if (p.outpatient) {
    L.push(`No urgent intervention needed. Will plan for ${nm} as an outpatient.`);
    L.push('Outpatient IR appointment to be arranged prior to discharge.');
    if (extra) L.push(dot(extra));
    L.push(`Please re-contact IR for ${(proc.brief_op || {}).recontact_for || 'any change in clinical status'}.`);
    L.push('IR will sign off. Please call with questions.');
  } else {
    L.push('No IR intervention indicated at this time.');
    if (extra) L.push(dot(extra));
    L.push('IR will sign off. Please call with questions.');
  }
  return L;
}
// The one-line plan the Brief summary and the List end with
function planShort(p, proc, ref) {
  const f = p.facts, s = p.status, c = String(f.plan.comment || '').trim().replace(/[.]$/, '');
  const set = !!(proc.key || proc.custom), name = set ? proc.short_name : 'procedure';
  if (procActive(p)) {
    const when = s === 'ready' ? v(f.plan.date) : 'pending suite availability';
    const bits = [set ? `${name} ${when}` : `procedure not set, ${when}`,
      p.sedation === 'Local only' ? 'local only, no NPO' : `${lc(p.sedation || 'Moderate')} sedation, NPO at MN`];
    if (proc.bleeding_risk === 'high') { bits.push('needs INR/CBC'); f.meds.forEach(m => bits.push(`hold ${m} ${holdOf(ref, m)}`)); }
    else if (proc.bleeding_risk === 'low' && f.meds.length) bits.push(`no hold for ${f.meds.join('/')}`);
    if ((proc.abx || {}).k === 'yes') bits.push(`${String(proc.abx.agent).split(' ')[0]} pre-procedure`);
    if (c) bits.push(c);
    const who = f.capacity === 'yes' ? 'patient' : (f.contact.name ? `${f.contact.rel} ${f.contact.name} ${f.contact.phone}`.trim() : '***');
    return bits.join(', ') + '. ' + (p.consented ? `Consented (${f.capacity === 'yes' ? 'patient' : v(f.contact.name)}).` : `Needs consent (${who}).`);
  }
  if (s === 'indeterminate') return `plan not decided yet${set ? ` (${name} under consideration)` : ''}${c ? ', ' + c : ''}.`;
  if (s === 'deferred') return `no ${name} for now${c ? ', ' + c : ''}. Re-contact for ${(proc.brief_op || {}).recontact_for || 'any change in clinical status'}.`;
  if (p.outpatient) return `${name} as outpatient, appointment before discharge.${c ? ' ' + c + '.' : ''} IR signed off.`;
  return `no IR intervention.${c ? ' ' + c + '.' : ''} IR signed off.`;
}
// What the rules say about this patient, one fact per line. Feeds the
// Overview prompt, the chat and the notes; the model words it, never decides it.
function readinessLines(p, proc, ref) {
  const f = p.facts, l = f.labs, I = [], B = ref.bleeding || {}, A = ref.antibiotics || {}, N = ref.fasting || {};
  if (!proc.bleeding_risk) {
    return [proc.custom
      ? 'This procedure was added by the resident and has NO reference entry yet: bleeding risk, antibiotic prophylaxis and consent wording are not set.'
      : 'No procedure is set yet.'];
  }
  const thr = B[proc.bleeding_risk] || {};
  I.push(`${proc.bleeding_risk === 'high' ? 'High' : 'Low'} bleeding risk procedure (${proc.name}).`);
  if (!f.meds.length) I.push('No blood thinners on file.');
  f.meds.forEach(m => I.push(proc.bleeding_risk === 'low' ? `${m}: do not withhold.` : `Hold ${m} for ${holdOf(ref, m)}; restart ${restartOf(ref, m)}.`));
  const inr = parseFloat(l.inr), plt = parseFloat(l.plt);
  if (proc.bleeding_risk === 'high') {
    if (!l.inr) I.push(`No INR on file. ${v(thr.labs)}.`);
    else if (inr > thr.inrMax) I.push(`INR ${l.inr} is ABOVE ${thr.inrMax} (goal ${thr.inrText}).`);
    else if (inr > thr.inr) I.push(`INR ${l.inr} is in the ${thr.inr} to ${thr.inrMax} range: attending decision.`);
    else I.push(`INR ${l.inr}${l.inr_date ? ` (${l.inr_date})` : ''} is within goal (${thr.inrText}).`);
  } else I.push(l.inr && inr > thr.inr ? `INR ${l.inr} is ABOVE ${thr.inr}.` : `INR not required. ${v(thr.labs)}.`);
  if (!l.plt) I.push(proc.bleeding_risk === 'high' ? 'No platelet count on file.' : 'Platelet count not required.');
  else I.push(plt < thr.plt ? `Platelets ${l.plt} are BELOW the threshold of ${thr.plt}.` : `Platelets ${l.plt} (transfuse if under ${thr.plt}).`);
  const a = proc.abx || {};
  if (a.k === 'yes') I.push(`Antibiotic: ${a.agent}. ${a.note} ${v(A.timing)}`);
  else if (a.k === 'cond') I.push(`Antibiotic depends on the patient: ${a.note}`);
  else if (a.k === 'no') I.push(`No routine antibiotic. ${a.note}`);
  else I.push('Antibiotic: no guideline entry for this procedure.');
  I.push(p.sedation === 'Local only' ? 'No fasting needed (local anesthetic only).' : `NPO for sedation: ${v(N.summary)}.`);
  if (p.consented) I.push('Consent obtained.');
  else if (f.capacity === 'yes') I.push('Consent not yet obtained; the patient can sign.');
  else if (f.capacity === 'no' && f.contact.name) I.push(f.contact.phone ? `Consent not yet obtained; call ${f.contact.rel} ${f.contact.name} at ${f.contact.phone}.` : `Consent not yet obtained and there is no phone number for ${f.contact.rel} ${f.contact.name}.`);
  else I.push(f.capacity === 'no' ? 'The patient cannot consent and no surrogate is on file.' : 'Capacity to consent has not been assessed.');
  return I;
}
// The guideline reference as one block — rides in system prompts (it holds no
// identifiers), and is what the Workbook shows read-only.
function referenceText(ref, procedures) {
  const B = ref.bleeding || {}, A = ref.antibiotics || {}, N = ref.fasting || {};
  const lo = B.low || {}, hi = B.high || {};
  return ['GUIDELINE REFERENCE (built in; the only source for thresholds, holds, antibiotics and fasting)',
    `Bleeding risk. Low risk: INR ${lo.inrText}, transfuse platelets under ${lo.plt}, ${String(lo.labs || '').toLowerCase()}, do not withhold blood thinners. High risk: INR ${hi.inrText}, transfuse platelets under ${hi.plt}, ${hi.labs}.`,
    'Holds before a high-risk procedure: ' + Object.entries(B.holds_before_high_risk || {}).map(([m, h]) => `${m} ${h.hold} (restart ${String(h.restart).toLowerCase()})`).join('; ') + '.',
    `Antibiotics. ${v(A.timing)} ` + procedures.filter(x => x.bleeding_risk).map(x => `${x.short_name}: ${(x.abx || {}).note || 'no entry'}${(x.abx || {}).k === 'yes' ? ' ' + x.abx.agent : ''}`).join(' | '),
    `Fasting: ${v(N.summary)}.`].join('\n');
}

// One patient as text: identity line (tokens supplied by the caller), status,
// plan, filed fields, rule lines. Used by the notes, the Overview and the chat.
//   names: { first_last, last_first, mrn } — token-form strings ('' when unknown)
function patientBlock(p, proc, ref, names = {}) {
  const f = p.facts, l = f.labs, x = f.exam, vt = f.vitals, out = [];
  const line = (label, value) => { if (value === 0 || (value && String(value).trim())) out.push(`${label}: ${value}`); };
  line('Patient name (First Last)', names.first_last);
  line('Patient name (Last, First)', names.last_first);
  line('MRN', names.mrn);
  line('Age', f.age); line('Sex', f.sex); line('Location', f.loc); line('Service', f.service);
  out.push(`Status: ${STATUS_LABEL[p.status]}${p.outpatient ? ' (outpatient plan)' : ''}. Procedure complete: ${p.complete ? 'yes' : 'no'}. Resident scrubbed in: ${p.scrubbed_in ? 'yes' : 'no'}.`);
  out.push(`Procedure: ${proc.key || proc.custom ? `${proc.name} (short name: ${proc.short_name})` : 'not set'}${proc.custom ? ' — added by the resident, no reference entry' : ''}`);
  if (procActive(p)) { line('Procedure date', f.plan.date || (p.status === 'ready' ? 'not set' : '')); line('Sedation', p.sedation); }
  out.push(`Attending: ${p.attending ? 'Dr. ' + p.attending : 'not set'}`);
  line('Reason for referral', f.reason); line('Chief complaint', f.cc); line('HPI', f.hpi); line('IR ask', f.ask);
  line('History (short)', f.hx); line('Diagnosis', f.dx); line('Assessment', f.assessment);
  const vit = [['BP', vt.bp], ['HR', vt.hr], ['Temp', vt.temp], ['RR', vt.rr], ['SpO2', vt.spo2]].filter(e => e[1]).map(e => `${e[0]} ${e[1]}`).join(', ');
  if (vit) out.push(`Vitals${vt.date ? ` (${vt.date})` : ''}: ${vit}`);
  const ex = ['General', 'HEENT', 'Heart', 'Lungs', 'Abdomen', 'Extremities'].filter(k => x[k]).map(k => `${k}: ${x[k]}`);
  if (ex.length) out.push(`Exam${x.source ? ` (${x.source === 'mine' ? "the resident's own exam" : 'from a pasted note, not the resident\'s own exam'})` : ''}:\n  ${ex.join('\n  ')}`);
  const labs = [['WBC', l.wbc], ['Hgb', l.hgb], ['platelets', l.plt], ['K', l.k], ['creatinine', l.cr]].filter(e => e[1]).map(e => `${e[0]} ${e[1]}`).join(', ');
  if (labs) out.push(`Labs${l.date ? ` (${l.date})` : ''}: ${labs}`);
  if (l.inr) out.push(`INR: ${l.inr}${l.inr_date ? ` (${l.inr_date})` : ''}`);
  if (f.imaging.length) out.push('Imaging:\n  ' + f.imaging.map(i => `${i.study || 'Study'}${i.date ? ` (${i.date})` : ''}: ${i.finding || ''}`).join('\n  '));
  out.push(`Blood thinners: ${f.meds.length ? f.meds.join(', ') : 'none on file'}`);
  out.push(`Capacity to consent: ${f.capacity || 'unclear'}`);
  if (f.contact.name) out.push(`Consent contact: ${[f.contact.rel, f.contact.name, f.contact.phone].filter(Boolean).join(' ')}`);
  f.flags.forEach(t => out.push(`Flag: ${t}`));
  f.conflicts.forEach(t => out.push(`Conflict between sources: ${t}`));
  out.push('', 'PLAN LINES (computed from the built-in rules — use verbatim as the plan bullets):', ...planLines(p, proc, ref).map(t => '- ' + t));
  out.push('', `SHORT PLAN (for the brief summary): ${planShort(p, proc, ref)}`);
  out.push('', 'RULE CHECK (computed from the built-in rules):', ...readinessLines(p, proc, ref).map(t => '- ' + t));
  return out.join('\n');
}
// What the procedure library holds for the notes that quote it
function procedureWording(proc) {
  const c = proc.consent || {}, b = proc.brief_op || {}, out = [];
  if (proc.custom && !Object.keys(c).length) return 'PROCEDURE LIBRARY ENTRY: none — this procedure was added by the resident and has no consent wording, findings text or post-procedure plan yet. Write *** where those are needed.';
  out.push('PROCEDURE LIBRARY ENTRY (stock wording — use verbatim where the template calls for it):');
  out.push(`Official procedure name: ${proc.name}`);
  for (const [k, label] of [['proc', 'Consent — procedure'], ['purpose', 'Consent — purpose'], ['benefit', 'Consent — benefit'], ['chance', 'Consent — chance of meeting goals'], ['risks', 'Consent — other risks'], ['options', 'Consent — other options']]) {
    if (c[k]) out.push(`${label}: ${c[k]}`);
  }
  if (b.findings) out.push(`Brief op — findings stock text: ${b.findings}`);
  if (Array.isArray(b.post_plan) && b.post_plan.length) out.push('Brief op — post-procedure plan:\n' + b.post_plan.map(t => '- ' + t).join('\n'));
  if (b.recontact_for) out.push(`Re-contact IR for: ${b.recontact_for}`);
  return out.join('\n');
}

// ============ File it: sort, extract, read the plan ============

const str = { type: 'STRING' };
const strs = { type: 'ARRAY', items: str };
const obj = (properties) => ({ type: 'OBJECT', properties });
const FILE_SCHEMA = obj({
  slot: str,
  patient: obj({ name: str, mrn: str, dob: str, sex: str, accession: str }),
  fields: obj({
    age: str, sex: str, loc: str, service: str, reason: str, cc: str, hpi: str, ask: str, hx: str, dx: str, assessment: str,
    vitals: obj({ date: str, bp: str, hr: str, temp: str, rr: str, spo2: str }),
    exam: obj({ source: str, General: str, HEENT: str, Heart: str, Lungs: str, Abdomen: str, Extremities: str }),
    labs: obj({ date: str, wbc: str, hgb: str, plt: str, cr: str, k: str, inr: str, inr_date: str }),
    imaging: { type: 'ARRAY', items: obj({ study: str, date: str, finding: str }) },
    meds_add: strs, meds_stop: strs, capacity: str,
    contact: obj({ name: str, rel: str, phone: str }),
    flags: strs, conflicts: strs
  }),
  plan: obj({ status: str, outpatient: str, procedure: str, date: str, sedation: str, attending: str, consented: str, comment: str })
});

const FILE_SYSTEM = `You file pasted chart text for an interventional radiology (IR) resident. The text has already been de-identified: bracketed tokens such as [NAME_1], [MRN_1], [DATE_2], [PHONE_1] stand for identifiers. Where a value is a token, copy the token exactly, brackets included. Never alter, guess, merge or explain tokens.

Do three things and return ONE JSON object and nothing else — no markdown, no code fence, no commentary.

1. "slot": the kind of source this is. One of:
   hp (an H&P or the consult request), progress (a progress note), labs (lab values), imaging (an imaging report), prior_ir (an earlier IR note), exam (the resident's own exam or dictation, or a plan typed in a sentence), other (list rows and anything else).

2. "patient" and "fields": values STATED in the text. Leave a field "" (or []) when the text does not state it. Never infer a value and never fill in a typical one.
   patient.name: the PATIENT's name exactly as it appears (usually one token). patient.mrn: the patient's medical record number (usually one token). patient.dob, patient.accession: as written. patient.sex: male or female.
   fields.age: a number. fields.sex: male or female. fields.loc: unit/bed. fields.service: the primary team.
   fields.reason: reason for referral, a few words. fields.cc: chief complaint. fields.hpi: the history of present illness, as written. fields.ask: what IR is asked to do, lower case, a few words. fields.hx: the key history in one short clause (for a one-line summary). fields.dx: the diagnosis the procedure is for. fields.assessment: one or two sentences.
   fields.vitals, fields.labs: values only, no units ("148/86", "9.8"). labs.date is the date of the lab set; labs.inr_date the date of the INR.
   fields.exam: one phrase per element. exam.source: "mine" when the text is the resident's own exam, "pasted" when it comes from another team's note.
   fields.imaging: one entry per report: study, date, the pertinent finding in a sentence.
   fields.meds_add: blood thinners the patient is ON, each as one of: heparin drip, SQ heparin, prophylactic enoxaparin, therapeutic enoxaparin, apixaban, rivaroxaban, dabigatran, warfarin, clopidogrel, ticagrelor, prasugrel, aspirin. fields.meds_stop: blood thinners the text says were stopped.
   fields.capacity: yes, no, or "" (not stated). fields.contact: the person who consents for the patient (name, relationship, phone).
   fields.flags: anything the text states that could stop or change the procedure (one short sentence each). fields.conflicts: facts that contradict each other WITHIN this text.

3. "plan": a change to the IR plan, ONLY when this text states one — a plan typed by the resident ("G tube Tuesday with Dr. …, moderate sedation, consent obtained"), or the request line of a new consult naming the procedure. Otherwise leave every plan field "".
   plan.status: ready (a procedure with a date), pending (a procedure, no date yet), indeterminate (the text says it is not yet decided what IR will do), deferred (holding off for now), signed_off (IR is signing off, or the procedure will be outpatient).
   plan.outpatient: "true" when the procedure is to be arranged as an outpatient, else "".
   plan.procedure: the KEY of the matching PROCEDURE LIBRARY entry; if nothing in the library matches, the procedure name as written.
   plan.date: the date as it appears — a date token, or the words used ("Tuesday", "tomorrow").
   plan.sedation: Local only, Minimal, Moderate, or Anesthesia.
   plan.attending: the IR attending as it appears (usually one token).
   plan.consented: "true" when consent has been obtained, "false" when the text says it is still needed, else "".
   plan.comment: the reason for deferring, or one extra plan line, as a short clause.

The JSON has exactly these keys:
{"slot":"","patient":{"name":"","mrn":"","dob":"","sex":"","accession":""},"fields":{"age":"","sex":"","loc":"","service":"","reason":"","cc":"","hpi":"","ask":"","hx":"","dx":"","assessment":"","vitals":{"date":"","bp":"","hr":"","temp":"","rr":"","spo2":""},"exam":{"source":"","General":"","HEENT":"","Heart":"","Lungs":"","Abdomen":"","Extremities":""},"labs":{"date":"","wbc":"","hgb":"","plt":"","cr":"","k":"","inr":"","inr_date":""},"imaging":[],"meds_add":[],"meds_stop":[],"capacity":"","contact":{"name":"","rel":"","phone":""},"flags":[],"conflicts":[]},"plan":{"status":"","outpatient":"","procedure":"","date":"","sedation":"","attending":"","consented":"","comment":""}}`;

const procedureLibraryText = procedures => 'PROCEDURE LIBRARY (key: short name — full name)\n' +
  (procedures.length ? procedures.map(x => `${x.key}: ${x.short_name} — ${x.name}`).join('\n') : '(empty)');
const buildFilePayload = ({ paste, procedures }) =>
  `${procedureLibraryText(procedures)}\n\n=== PASTED TEXT ===\n${paste}`;

const s = x => (typeof x === 'string' ? x.trim() : (typeof x === 'number' ? String(x) : ''));
const list = x => (Array.isArray(x) ? x.map(s).filter(Boolean) : []);
const tri = x => (x === true || /^true$/i.test(s(x)) ? true : x === false || /^false$/i.test(s(x)) ? false : null);
// The model's JSON → a well-formed extraction (still token form). Anything
// missing or off-list is dropped rather than trusted.
function parseFile(parsed) {
  const j = parsed && typeof parsed === 'object' ? parsed : {};
  const f = j.fields && typeof j.fields === 'object' ? j.fields : {};
  const pt = j.patient && typeof j.patient === 'object' ? j.patient : {};
  const pl = j.plan && typeof j.plan === 'object' ? j.plan : {};
  const sub = (o, keys) => Object.fromEntries(keys.map(k => [k, s((o || {})[k])]));
  const sex = x => (/^f/i.test(s(x)) ? 'female' : /^m/i.test(s(x)) ? 'male' : '');
  const status = s(pl.status).toLowerCase().replace(/[\s-]+/g, '_');
  const sedation = SEDATIONS.find(x => x.toLowerCase() === s(pl.sedation).toLowerCase()) || '';
  return {
    slot: SLOT_KEYS.includes(s(j.slot)) ? s(j.slot) : 'other',
    patient: { name: s(pt.name), mrn: s(pt.mrn), dob: s(pt.dob), sex: sex(pt.sex), accession: s(pt.accession) },
    fields: {
      ...sub(f, ['age', 'loc', 'service', 'reason', 'cc', 'hpi', 'ask', 'hx', 'dx', 'assessment']),
      sex: sex(f.sex),
      vitals: sub(f.vitals, ['date', 'bp', 'hr', 'temp', 'rr', 'spo2']),
      exam: { ...sub(f.exam, ['General', 'HEENT', 'Heart', 'Lungs', 'Abdomen', 'Extremities']), source: /^mine$/i.test(s((f.exam || {}).source)) ? 'mine' : (s((f.exam || {}).source) ? 'pasted' : '') },
      labs: sub(f.labs, ['date', 'wbc', 'hgb', 'plt', 'cr', 'k', 'inr', 'inr_date']),
      imaging: (Array.isArray(f.imaging) ? f.imaging : []).map(i => sub(i, ['study', 'date', 'finding'])).filter(i => i.study || i.finding),
      meds_add: list(f.meds_add), meds_stop: list(f.meds_stop),
      capacity: /^(yes|no)$/i.test(s(f.capacity)) ? s(f.capacity).toLowerCase() : '',
      contact: sub(f.contact, ['name', 'rel', 'phone']),
      flags: list(f.flags), conflicts: list(f.conflicts)
    },
    plan: {
      status: STATUSES.includes(status) ? status : (status === 'signedoff' ? 'signed_off' : ''),
      outpatient: tri(pl.outpatient) === true,
      procedure: s(pl.procedure), date: s(pl.date), sedation,
      attending: s(pl.attending), consented: tri(pl.consented), comment: s(pl.comment)
    }
  };
}

// Extraction → facts. Scalars stated in the paste replace what was on file;
// lists grow (imaging, flags, conflicts) or change by name (blood thinners).
// Returns the new facts and, for the "what changed" list, the labels of the
// fields that moved — values are added by the caller, restored for display.
function mergeFacts(current, ex) {
  const f = normFacts(JSON.parse(JSON.stringify(current || {})));
  const changed = [];
  const put = (target, key, value, label) => {
    if (!value || target[key] === value) return;
    target[key] = value;
    if (label && !changed.includes(label)) changed.push(label);
  };
  const x = ex.fields;
  put(f, 'age', x.age, 'Age and sex'); put(f, 'sex', x.sex, 'Age and sex');
  put(f, 'loc', x.loc, 'Location'); put(f, 'service', x.service, 'Service');
  put(f, 'reason', x.reason, 'Reason for referral'); put(f, 'cc', x.cc, 'Chief complaint');
  put(f, 'hpi', x.hpi, 'HPI'); put(f, 'ask', x.ask, 'IR ask'); put(f, 'hx', x.hx, 'History');
  put(f, 'dx', x.dx, 'Diagnosis'); put(f, 'assessment', x.assessment, 'Assessment');
  if (!f.dx && f.reason) f.dx = f.reason;
  for (const k of ['date', 'bp', 'hr', 'temp', 'rr', 'spo2']) put(f.vitals, k, x.vitals[k], 'Vitals');
  let exam = false;
  for (const k of ['General', 'HEENT', 'Heart', 'Lungs', 'Abdomen', 'Extremities']) {
    if (x.exam[k] && f.exam[k] !== x.exam[k]) { f.exam[k] = x.exam[k]; exam = true; }
  }
  if (exam) { f.exam.source = x.exam.source || 'pasted'; changed.push('Exam'); }
  for (const k of ['date', 'wbc', 'hgb', 'plt', 'cr', 'k']) put(f.labs, k, x.labs[k], 'Labs');
  if (x.labs.inr && (f.labs.inr !== x.labs.inr || (x.labs.inr_date && f.labs.inr_date !== x.labs.inr_date))) {
    f.labs.inr = x.labs.inr;
    f.labs.inr_date = x.labs.inr_date || x.labs.date || f.labs.inr_date || '';
    changed.push('INR');
  }
  const key = i => `${i.study}|${i.date}|${i.finding}`.toLowerCase();
  const seen = new Set(f.imaging.map(key));
  const newImaging = x.imaging.filter(i => !seen.has(key(i)));
  if (newImaging.length) { f.imaging.push(...newImaging); changed.push('Imaging'); }
  const lower = f.meds.map(m => m.toLowerCase());
  const add = x.meds_add.filter(m => !lower.includes(m.toLowerCase()));
  if (add.length) { f.meds.push(...add); changed.push('Blood thinners'); }
  const stop = x.meds_stop.map(m => m.toLowerCase());
  if (f.meds.some(m => stop.includes(m.toLowerCase()))) { f.meds = f.meds.filter(m => !stop.includes(m.toLowerCase())); changed.push('Blood thinners stopped'); }
  put(f, 'capacity', x.capacity, 'Capacity to consent');
  if (x.contact.name) {
    const same = f.contact.name === x.contact.name;
    const next = { name: x.contact.name, rel: x.contact.rel || (same ? f.contact.rel : ''), phone: x.contact.phone || (same ? f.contact.phone : '') };
    if (JSON.stringify(next) !== JSON.stringify(f.contact)) { f.contact = next; changed.push('Consent contact'); }
  }
  for (const [k, label] of [['flags', 'Flags'], ['conflicts', 'Conflicts']]) {
    const have = new Set(f[k].map(t => t.toLowerCase()));
    const more = x[k].filter(t => !have.has(t.toLowerCase()));
    if (more.length) { f[k].push(...more); changed.push(label); }
  }
  return { facts: f, changed };
}

// ============ Overview ============

const OVERVIEW_SCHEMA = obj({ bullets: { type: 'ARRAY', items: obj({ kind: str, text: str }) } });
const OVERVIEW_KINDS = ['red_flag', 'need', 'pending'];
const OVERVIEW_SYSTEM = `You write the Overview for ONE patient on an interventional radiology (IR) resident's list: a flat list of bullets that says what needs attention before the procedure. Use only the PATIENT block you are given; its RULE CHECK lines are computed from the built-in guideline reference — state them, never recompute or contradict them. Bracketed tokens such as [NAME_1] or [DATE_2] are redacted identifiers: copy them exactly, never alter or explain them.

Each bullet is one short complete sentence. Kinds:
- red_flag: something that could stop the case or harm the patient (a lab over threshold, no one who can consent, a conflict between sources, a stated flag).
- need: information or a decision that is missing (no INR on file for a high-risk procedure, no attending, no date for a Ready patient, an exam that is not the resident's own, a custom procedure with no reference entry).
- pending: a step that is planned but not done yet (hold a blood thinner, give an antibiotic, NPO, obtain consent).

Keep it as brief as possible. No bullet for anything that is fine, no restating the summary, no advice beyond the data, at most 8 bullets, most important first. When no procedure is active (indeterminate, deferred or signed off) only real open issues remain — often none.

RESIDENT FEEDBACK, when present, lists earlier bullets the resident rated. Do not write bullets like the ones marked NOT USEFUL (same point, same wording); keep writing the kind marked USEFUL. A note explains why.

Return ONE JSON object and nothing else: {"bullets":[{"kind":"red_flag|need|pending","text":"…"}]}`;
function feedbackText(rows) {
  const down = rows.filter(r => r.rating === 'down'), up = rows.filter(r => r.rating === 'up');
  if (!down.length && !up.length) return '';
  const fmt = r => `- ${r.text}${r.note ? ` (resident's note: ${r.note})` : ''}`;
  return ['RESIDENT FEEDBACK on earlier bullets',
    ...(down.length ? ['NOT USEFUL — stop writing bullets like these:', ...down.map(fmt)] : []),
    ...(up.length ? ['USEFUL — this kind is wanted:', ...up.map(fmt)] : [])].join('\n');
}
const buildOverviewPayload = ({ block, feedback }) =>
  `=== PATIENT ===\n${block}${feedback ? `\n\n${feedback}` : ''}`;
// A bullet keeps its feedback across regenerations by what it says, tokens
// reduced to their type so a renumbered token is still the same bullet
const bulletHash = text => crypto.createHash('sha256')
  .update(String(text || '').replace(TOKEN(), t => `[${stemOf(t)}]`).toLowerCase().replace(/[^a-z0-9\[\]]+/g, ' ').trim())
  .digest('hex').slice(0, 32);
function parseOverview(parsed) {
  const rows = parsed && Array.isArray(parsed.bullets) ? parsed.bullets : [];
  const seen = new Set();
  return rows.map(b => ({ kind: OVERVIEW_KINDS.includes(s(b && b.kind)) ? s(b.kind) : 'need', text: s(b && b.text).replace(/^[-•*]\s*/, '') }))
    .filter(b => b.text && !seen.has(b.text.toLowerCase()) && seen.add(b.text.toLowerCase()))
    .slice(0, 8)
    .map(b => ({ ...b, hash: bulletHash(b.text) }));
}

// ============ Chat ============

const CHAT_SYSTEM = `You are the assistant inside an interventional radiology resident's workflow tool. Answer the resident's question using only the data in the message. If the data does not contain the answer, say so in one sentence. Do not invent values.

Be brief: one to four sentences, or a short list with one item per line. Plain text only, no markdown.

Identifiers have been replaced with tokens such as [NAME_1], [MRN_1], [PHONE_1], [DATE_1]. Copy tokens exactly, brackets included, and never guess what they stand for. Dates appear as day offsets from today: D+0 is today, D+3 is three days from now, D-2 was two days ago, each followed by its weekday. The DATE KEY gives the offset of every date token; reason with the offsets, and when you state a date write the offset (for example D+3), not a token.`;
// The whole context for one question. Every argument is already in the
// request's token space.
function buildChatPayload({ today, open, notes, bullets, schedule, list, recent, dateKey, history, question }) {
  const wd = WEEKDAY[utc(today).getUTCDay()];
  return [`TODAY is D+0 (${wd}).`, '',
    '=== OPEN PATIENT ===', open || '(no patient is open)', '',
    "Resident's own notes on this patient:", ...(notes.length ? notes.map(n => '- ' + n) : ['- none']), '',
    'Overview bullets on this patient:', ...(bullets.length ? bullets.map(b => `- [${b.kind}] ${b.text}`) : ['- none']), '',
    '=== SCHEDULE (status Ready, by date) ===', ...(schedule.length ? schedule.map(x => '- ' + x) : ['- nothing scheduled']), '',
    '=== WORKUP LIST (all patients) ===', ...(list.length ? list.map(x => '- ' + x) : ['- no patients']), '',
    '=== RECENTLY ENTERED (newest first) ===', ...(recent.length ? recent : ['- nothing entered yet']), '',
    '=== DATE KEY ===', ...(dateKey.length ? dateKey : ['(no dated tokens)']), '',
    ...(history.length ? ['=== CONVERSATION SO FAR ===', ...history.map(m => `${m.role === 'user' ? 'RESIDENT' : 'ASSISTANT'}: ${m.text}`), ''] : []),
    '=== QUESTION ===', question].join('\n');
}

// ============ Case log ============

// Lines the resident changed before copying: lines of the copied text that
// are not lines of the generated one
function linesChanged(generated, copied) {
  const gen = new Set(String(generated || '').split('\n'));
  const now = String(copied || '').split('\n');
  return { changed: now.filter(l => !gen.has(l)).length, total: now.length };
}
const caseTable = rows => ['Date\tProcedure\tCPT\tAttending\tRole\tSite\tPatient type\tHow it went\tWhat I learned',
  ...rows.map(c => [c.case_date, c.procedure_name, c.cpt, c.attending, c.role, c.site, c.patient_type, c.went, c.learned]
    .map(x => String(x || '').replace(/\s+/g, ' ')).join('\t'))].join('\n');

module.exports = {
  KEY_VERSION, configured, setKey, encryptJson, decryptJson, sealMap, openMap, openExtra, sealAt, openAt, nowIso, mrnHash, nameHash, normMrn, normName,
  rebase, pruneMap, restore, retoken, tokenCounts, wholeToken, mapStrings,
  todayKey, usDate, monthOf, monthLabel, addDays, dayOffset, offsetLabel, expandOffsets, resolvePlanDate, dateKeyLines,
  STATUSES, STATUS_LABEL, CARRY_DEFAULT, SEDATIONS, ROLES, OUTPUTS, OUTPUT_KEYS, SLOT_KEYS, SLOT_LABEL, TBD_PROC,
  procActive, emptyFacts, normFacts, customProcedure, rankProcedures, findProcedure,
  planLines, planShort, readinessLines, referenceText, patientBlock, procedureWording,
  FILE_SYSTEM, FILE_SCHEMA, buildFilePayload, parseFile, mergeFacts,
  OVERVIEW_SYSTEM, OVERVIEW_SCHEMA, buildOverviewPayload, feedbackText, parseOverview, bulletHash,
  CHAT_SYSTEM, buildChatPayload, linesChanged, caseTable
};
