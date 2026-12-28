// IR workspace routes (/api/ir/*). Everything here is IR-only: it reads and
// writes ir_* tables and nothing else. The shared pieces come in as `deps`
// from server.js — the database, the ONE redaction (irRedact =
// redactReversible + YEARLESS_DATE), the ONE model call (irModelCall: Claude
// only when the redaction model pass succeeded, else Gemini), the template
// records, and the JSON parser.
//
// The shape of every model-backed route:
//   1. open the patient: decrypt the identifiers and the cumulative token map
//   2. start a redaction state that CONTINUES from that map
//   3. bring stored token-form text in by rebasing it through its own row map
//   4. irRedact() everything that will leave — new text and stored text alike
//   5. irModelCall(); the reply is token form
//   6. store token form + the pruned map (sealed); answer with restored text
// Logs carry labels, ids, counts and error codes — never text, never a
// provider's error message.

const express = require('express');
const scrub = require('./scrub');
const ir = require('./ir');
const S = require('./irstore');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PASTE_CHARS = 60000;
const MAX_NOTE_CHARS = 40000;
const MAX_SHORT_CHARS = 2000;
const SOURCE_BUDGET_CHARS = 80000;     // newest pastes first, up to this much, feed a note
const CHAT_HISTORY = 12;
const WORKBOOK_ROWS = 300;

const bad = message => Object.assign(new Error(message), { status: 400 });
const notFound = message => Object.assign(new Error(message), { status: 404 });
const clean = (v, max) => (typeof v === 'string' ? v.replace(/\r\n?/g, '\n').trim().slice(0, max) : '');

module.exports = function mountIrWorkspace(app, deps) {
  const { db, requireDb, irRedact, irModelCall, getIrTemplates, parseModelJson, modelDisplayName } = deps;
  const router = express.Router();

  // ---- Gate: no key, no IR storage ----
  let warned = false;
  router.use((req, res, next) => {
    if (!S.configured()) {
      if (!warned) { warned = true; console.error('[ir] IR_KEY is not configured — IR workspace routes are refusing requests'); }
      return res.status(503).json({ error: 'IR storage key not configured' });
    }
    if (!requireDb(res)) return;
    next();
  });
  const route = (label, fn) => async (req, res) => {
    try {
      await fn(req, res);
    } catch (e) {
      if (e.status === 400 || e.status === 404) return res.status(e.status).json({ error: e.message });
      if (e.isRefusal) return res.status(422).json({ error: e.message });
      // Never the message: it can quote a provider response or a row
      console.error(`IR ${label} failed: ${e.code || e.status || e.name}`);
      const busy = e.status === 429 || e.code === 429;
      res.status(busy ? 503 : 500).json({ error: busy ? 'The model is busy right now — wait a few seconds and try again.' : `IR ${label} failed — try again.` });
    }
  };

  // ============ Reference data ============

  const PROC_COLS = 'key, name, short_name, bleeding_risk, suggested_cpt, default_sedation, abx, consent, brief_op, custom, use_count, created_at';
  const loadProcedures = async () => S.rankProcedures(await db.many(`select ${PROC_COLS} from ir_procedures`), '');
  async function loadReference() {
    const rows = await db.many(`select key, source, body, verified_at from ir_reference`);
    const ref = {}, sources = {};
    for (const r of rows) { ref[r.key] = r.body; sources[r.key] = { source: r.source, verified_at: r.verified_at }; }
    return { ref, sources };
  }
  const procOf = (procedures, key) => procedures.find(x => x.key === key) || S.TBD_PROC;
  // A name typed in the type-ahead or read from a paste → its library row, created when new
  async function ensureProcedure(procedures, text) {
    const hit = S.findProcedure(procedures, text);
    if (hit) return hit;
    const name = clean(text, 120);
    if (!name) return null;
    if (Object.keys(scrub.patternScrub(name).counts).length) throw bad('A procedure name cannot contain an identifier (a date, a number that looks like an MRN, or a doctor\'s name).');
    const row = S.customProcedure(name, procedures.map(x => x.key));
    const saved = await db.one(
      `insert into ir_procedures (key, name, short_name, custom) values ($1, $2, $3, true) returning ${PROC_COLS}`,
      [row.key, row.name, row.short_name]);
    procedures.push(saved);
    return saved;
  }
  const bumpProcedure = key => (key ? db.query(`update ir_procedures set use_count = use_count + 1 where key = $1`, [key]) : null);

  // ============ Patients: open, view, save ============

  // The row plus what the key unlocks. map/ident are null once de-identified
  // (or when the key cannot read them) — everything downstream copes.
  async function openPatient(id) {
    if (!UUID_RE.test(String(id || ''))) throw notFound('Patient not found');
    const row = await db.one(`select * from ir_patients where id = $1`, [id]);
    if (!row) throw notFound('Patient not found');
    return opened(row);
  }
  function opened(row) {
    const ident = row.scrubbed ? null : S.decryptJson(row.ident_ct, row.ident_iv, row.ident_tag);
    const map = row.scrubbed ? null : S.openMap(row);
    return { row, ident, map, facts: S.normFacts(row.facts) };
  }
  // What the rules read. `facts` in whatever token space the caller chose.
  const planOf = (row, facts) => ({
    status: row.status, outpatient: row.outpatient, sedation: row.sedation, attending: row.attending,
    consented: row.consented, complete: row.complete, scrubbed_in: row.scrubbed_in, facts
  });
  const nameParts = ident => {
    const n = (ident && ident.name) || {};
    return { last: n.last || '', first: n.first || '' };
  };
  const displayName = (o) => {
    const { last, first } = nameParts(o.ident);
    return last || first ? [last, first].filter(Boolean).join(', ') : o.row.record_no;
  };
  // The patient's identity as tokens of a redaction state, for prompts
  function nameTokens(state, ident) {
    if (!ident) return {};
    const { last, first } = nameParts(ident);
    const fl = [first, last].filter(Boolean).join(' ');
    const lf = last && first ? `${last}, ${first}` : (last || first);
    return {
      first_last: fl ? scrub.tokenFor(state, 'NAME', fl) : '',
      last_first: lf ? scrub.tokenFor(state, 'NAME', lf) : '',
      mrn: ident.mrn ? scrub.tokenFor(state, 'MRN', ident.mrn) : ''
    };
  }
  // Text that never went through a model-backed redaction (a typed comment, a
  // note, an edited draft) → token form. Known identifiers first, then the
  // full redaction; if its model pass is down the value is sealed whole.
  async function sealText(text, state) {
    const t = clean(text, MAX_NOTE_CHARS);
    if (!t) return '';
    const red = await irRedact({ t: S.retoken(t, state.map) }, state);
    return red.ok ? red.texts.t : S.wholeToken(t, state);
  }
  const savePatientMap = (client, id, map) =>
    client.query(`update ir_patients set map_ct = $2, map_iv = $3, map_tag = $4 where id = $1`, [id, ...S.sealMap(map)]);
  // The date of the shift this patient was last carried over from ('YYYY-MM-DD'), or ''.
  // Server-side only: it becomes a day offset in the Overview prompt and is never sent to the browser.
  async function carriedFrom(patientId) {
    const r = await db.one(
      `select to_char(s.shift_date, 'YYYY-MM-DD') as shift_date from ir_plan_events e join ir_shifts s on s.id = e.from_shift_id
        where e.patient_id = $1 and e.via = 'carry_over' order by e.id desc limit 1`, [patientId]);
    return r ? r.shift_date : '';
  }
  // One row of plan history. The procedure day is kept as an offset from the
  // consult date (no calendar date), the time it changed encrypted, the month in the clear.
  function planEvent(client, patientId, status, procedureKey, dateToken, map, consulted, via, today) {
    const date = dateToken ? S.restore(dateToken, map) : '';
    const off = date && consulted ? S.dayOffset(date, consulted) : null;
    return client.query(
      `insert into ir_plan_events (patient_id, status, procedure_key, day_offset, via, month, at_ct, at_iv, at_tag)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [patientId, status, procedureKey, off, via, S.monthOf(today), ...S.sealAt(S.nowIso())]);
  }
  // Filed data or the plan moved: the Overview and every built note are out of date
  const markStale = (client, id) => Promise.all([
    client.query(`update ir_patients set overview_stale = true where id = $1`, [id]),
    client.query(`update ir_note_drafts set stale = true where patient_id = $1`, [id])
  ]);

  // The brief summary by rule: what the Overview and the List show until the
  // Brief summary output has been built for the current data (and whenever
  // that one is out of date). Always current, never a model call.
  function ruleBlurb(o, proc, ref) {
    const f = S.mapStrings(o.facts, t => S.restore(t, o.map));
    const l = f.labs;
    const sx = f.sex === 'female' ? 'F' : f.sex === 'male' ? 'M' : '';
    const who = `${displayName(o)}${o.ident && o.ident.mrn ? ' ' + o.ident.mrn : ''}${f.loc ? ` (${f.loc})` : ''}`;
    const hx = [f.age ? `${f.age} yo${sx ? ' ' + sx : ''}` : '', f.hx ? `w/ ${f.hx}` : ''].filter(Boolean).join(' ');
    const set = [['WBC', l.wbc], ['Hgb', l.hgb], ['plt', l.plt], ['Cr', l.cr]].filter(e => e[1]).map(e => e.join(' ')).join(', ');
    const labs = [set ? set + (l.date ? ` (${l.date})` : '') : '', l.inr ? `INR ${l.inr}${l.inr_date ? ` (${l.inr_date})` : ''}` : ''].filter(Boolean).join(', ');
    return `${who} —${hx ? ' ' + hx + '.' : ''}${labs ? ' ' + labs + '.' : ''}${f.meds.length ? ` On ${f.meds.join(', ')}.` : ''} Plan: ${S.planShort(planOf(o.row, f), proc, ref)}`;
  }
  // A built Brief summary stands in for the rule line only while it is current (or the resident edited it)
  const blurbCurrent = d => !!d && (!d.stale || d.edited);

  // The full patient for the Patients tab, everything restored for the screen
  async function patientDetail(id, { touch = false } = {}) {
    if (touch && UUID_RE.test(String(id || ''))) await db.query(`update ir_patients set opened_seq = nextval('ir_touch_seq'), opened_ct = $2, opened_iv = $3, opened_tag = $4 where id = $1 and not scrubbed`, [id, ...S.sealAt(S.nowIso())]);
    const o = await openPatient(id);
    const [procedures, { ref }, inputs, notes, feedback, drafts] = await Promise.all([
      loadProcedures(), loadReference(),
      db.many(`select id, slot, chars, month, map_ct, map_iv, map_tag from ir_inputs where patient_id = $1 order by id desc`, [id]),
      db.many(`select id, text_redacted, map_ct, map_iv, map_tag from ir_overview_notes where patient_id = $1 order by sort_order, id`, [id]),
      db.many(`select suggestion_hash, rating, note_redacted, read, map_ct, map_iv, map_tag from ir_overview_feedback where patient_id = $1`, [id]),
      db.many(`select doc_key, text_redacted, to_confirm, map_ct, map_iv, map_tag, edited, stale, model from ir_note_drafts where patient_id = $1`, [id])
    ]);
    const proc = procOf(procedures, o.row.procedure_key);
    const facts = S.mapStrings(o.facts, t => S.restore(t, o.map));
    const fb = Object.fromEntries(feedback.map(r => [r.suggestion_hash, r]));
    const draftView = {};
    for (const d of drafts) {
      const map = S.openMap(d);
      draftView[d.doc_key] = {
        text: S.restore(d.text_redacted, map), edited: d.edited, stale: d.stale,
        to_confirm: (d.to_confirm || []).map(t => S.restore(t, map)), model_name: modelDisplayName(d.model)
      };
    }
    const { last, first } = nameParts(o.ident);
    return {
      id: o.row.id, record_no: o.row.record_no, deidentified: o.row.scrubbed,
      name: { last, first, display: displayName(o) }, mrn: (o.ident && o.ident.mrn) || '',
      // MRNs seen in this patient's pastes that are not theirs (kept in the encrypted identifier blob)
      mrn_discrepancy: (o.ident && Array.isArray(o.ident.mrn_notes) ? o.ident.mrn_notes : []),
      status: o.row.status, outpatient: o.row.outpatient, sedation: o.row.sedation, attending: o.row.attending,
      consented: o.row.consented, complete: o.row.complete, scrubbed_in: o.row.scrubbed_in,
      procedure: { key: proc.key, name: proc.name, short_name: proc.short_name, bleeding_risk: proc.bleeding_risk, custom: !!proc.custom,
        // A custom procedure with nothing set yet: the UI says so instead of guessing
        no_reference: !!proc.custom && !proc.bleeding_risk && !Object.keys(proc.consent || {}).length },
      facts,
      // `at` is the filing time, readable only through the key; the month is all that is stored in the clear
      sources: inputs.map(i => ({ id: i.id, slot: i.slot, label: S.SLOT_LABEL[i.slot] || i.slot, chars: i.chars, at: (o.row.scrubbed ? null : S.openExtra(i).at) || null, month: i.month })),
      overview: {
        summary: blurbCurrent(draftView.blurb) ? draftView.blurb.text : ruleBlurb(o, proc, ref),
        stale: o.row.overview_stale, built: o.row.overview_built,
        bullets: (o.row.overview || []).map(b => {
          const f = fb[b.hash];
          return { hash: b.hash, kind: b.kind, text: S.restore(b.text, o.map),
            rating: (f && f.rating) || '', note: f ? S.restore(f.note_redacted, S.openMap(f)) : '', read: !!(f && f.read) };
        }),
        notes: notes.map(n => ({ id: n.id, text: S.restore(n.text_redacted, S.openMap(n)) }))
      },
      drafts: draftView,
      consulted: (o.ident && o.ident.consulted) || '', consult_month: o.row.consult_month, opened: Number(o.row.opened_seq)
    };
  }

  // ============ Shifts ============
  // A shift is one list of patients. The current shift is the newest one, by
  // when it was created; a date can have several (day into night). The date
  // and Day/Night are recorded from the clock for the Workbook and are never
  // asked for or shown on the IR pages. Operational, so plaintext.
  const SHIFT_COLS = `id, to_char(shift_date, 'YYYY-MM-DD') as shift_date, shift_type, carried_from_shift_id, note`;
  const shiftOut = s => (s ? { id: Number(s.id), shift_date: s.shift_date, shift_type: s.shift_type, carried_from_shift_id: s.carried_from_shift_id === null ? null : Number(s.carried_from_shift_id) } : null);
  const currentShift = () => db.one(`select ${SHIFT_COLS} from ir_shifts order by started_at desc, id desc limit 1`);
  const sameShift = (a, b) => a !== null && b !== null && String(a) === String(b);
  const dayGap = (from, to) => Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86400000);
  // The clock that dates a shift: the hospital's, not the server's (UTC)
  const SHIFT_TZ = 'America/New_York';

  // Rail, List and the chat's dropdown: one light row per patient. With a
  // shift running these are that shift's patients and no others; before the
  // first shift, everyone. Patients on other shifts stay in the Workbook and
  // the Case log, and filing a paste for one moves them onto the current shift.
  async function patientRows() {
    const shift = await currentShift();
    const [every, procedures, { ref }, blurbs, reads] = await Promise.all([
      db.many(`select * from ir_patients order by length(record_no), record_no`),
      loadProcedures(), loadReference(),
      db.many(`select patient_id, text_redacted, map_ct, map_iv, map_tag from ir_note_drafts where doc_key = 'blurb' and (not stale or edited)`),
      db.many(`select patient_id, suggestion_hash from ir_overview_feedback where read`)
    ]);
    const blurbOf = Object.fromEntries(blurbs.map(b => [b.patient_id, b]));
    const readSet = new Set(reads.map(r => r.patient_id + '|' + r.suggestion_hash));
    const rows = every.filter(row => !shift || sameShift(row.shift_id, shift.id));
    return rows.map(row => {
      const o = opened(row);
      const proc = procOf(procedures, row.procedure_key);
      const b = blurbOf[row.id];
      const open = (row.overview || []).filter(x => !readSet.has(row.id + '|' + x.hash));
      return {
        id: row.id, record_no: row.record_no, deidentified: row.scrubbed,
        name: displayName(o), last: (o.ident && nameParts(o.ident).last) || '', mrn: (o.ident && o.ident.mrn) || '',
        status: row.status, outpatient: row.outpatient, complete: row.complete,
        procedure: proc.short_name, loc: S.restore(o.facts.loc, o.map) || '',
        flags: open.filter(x => x.kind === 'red_flag').length, needed: open.filter(x => x.kind === 'need').length,
        blurb: b ? S.restore(b.text_redacted, S.openMap(b)) : ruleBlurb(o, proc, ref),
        opened: Number(row.opened_seq)
      };
    });
  }

  router.get('/bootstrap', route('bootstrap', async (req, res) => {
    const [procedures, { ref, sources }] = await Promise.all([loadProcedures(), loadReference()]);
    res.json({
      procedures, reference: ref, reference_sources: sources,
      outputs: S.OUTPUTS, statuses: S.STATUSES.map(k => [k, S.STATUS_LABEL[k]]), sedations: S.SEDATIONS, roles: S.ROLES
    });
  }));
  router.get('/patients', route('patient list', async (req, res) => {
    res.json({ patients: await patientRows(), shift: shiftOut(await currentShift()) });
  }));
  router.get('/patients/:id', route('patient load', async (req, res) => {
    res.json({ patient: await patientDetail(req.params.id, { touch: req.query.open === '1' }) });
  }));

  // ============ Shift routes ============
  // What Start New Shift offers.
  //   groups  — the previous list, by status in display order: the current
  //             shift's patients, or before the first shift every patient
  //             there is. Ready, pending and indeterminate come ticked;
  //             deferred and signed off unticked.
  //   earlier — patients on no shift or an older one, opened or filed to in
  //             the past 14 days. All unticked.
  // De-identified patients are in neither. No shift date is sent.
  const EARLIER_DAYS = 14;
  const openedAt = row => { const b = S.decryptJson(row.opened_ct, row.opened_iv, row.opened_tag); return (b && b.at) || null; };
  async function carryOffer() {
    const [shift, rows, procedures] = await Promise.all([
      currentShift(), db.many(`select * from ir_patients where not scrubbed order by length(record_no), record_no`), loadProcedures()]);
    const candidate = (r, checked) => {
      const o = opened(r);
      return { id: r.id, record_no: r.record_no, name: displayName(o), last: (o.ident && nameParts(o.ident).last) || '', mrn: (o.ident && o.ident.mrn) || '',
        status: r.status, status_label: S.STATUS_LABEL[r.status], complete: r.complete, procedure: procOf(procedures, r.procedure_key).short_name, checked };
    };
    const onPrevious = r => (shift ? sameShift(r.shift_id, shift.id) : true);
    const previous = rows.filter(onPrevious);
    const groups = S.STATUSES.map(status => ({
      status, label: S.STATUS_LABEL[status], checked: S.CARRY_DEFAULT.includes(status),
      patients: previous.filter(r => r.status === status).map(r => candidate(r, S.CARRY_DEFAULT.includes(status)))
    })).filter(g => g.patients.length);
    // Recent enough: the encrypted last-opened time, or for a row from before
    // that was kept, the time of its latest filing
    const others = rows.filter(r => !onPrevious(r));
    const legacy = others.filter(r => !r.opened_ct).map(r => r.id);
    const filed = legacy.length ? await db.many(
      `select distinct on (patient_id) patient_id, map_ct, map_iv, map_tag from ir_inputs where patient_id = any($1::uuid[]) order by patient_id, id desc`, [legacy]) : [];
    const filedAt = Object.fromEntries(filed.map(i => [i.patient_id, S.openExtra(i).at || null]));
    const cutoff = Date.now() - EARLIER_DAYS * 86400000;
    const earlier = others.map(r => ({ r, at: Date.parse(openedAt(r) || filedAt[r.id] || '') }))
      .filter(x => x.at >= cutoff)
      .sort((a, b) => S.STATUSES.indexOf(a.r.status) - S.STATUSES.indexOf(b.r.status) || b.at - a.at)
      .map(x => candidate(x.r, false));
    return { shift: shiftOut(shift), groups, earlier, total: previous.length + earlier.length };
  }
  router.get('/shifts/current', route('shift', async (req, res) => {
    res.json(await carryOffer());
  }));
  // Start a new shift: always a new row, which becomes the current one. Its
  // date and Day/Night (Day from 6 to 18) come from the clock in New York.
  // carry_patient_ids move to it from wherever they were — the previous list,
  // an older shift, or no shift at all; everyone else stays where they were.
  // With no ids the new list starts empty. A de-identified patient never
  // moves. Nothing is deleted.
  router.post('/shifts', route('shift start', async (req, res) => {
    const b = req.body || {};
    const ids = [...new Set((Array.isArray(b.carry_patient_ids) ? b.carry_patient_ids : []).map(String))];
    if (ids.some(id => !UUID_RE.test(id))) throw bad('Unknown patient in the carry-over list.');
    const previous = await currentShift();
    const out = await db.tx(async client => {
      const shift = (await client.query(
        `insert into ir_shifts (shift_date, shift_type, carried_from_shift_id, note, started_at)
         select (t.at at time zone '${SHIFT_TZ}')::date,
                case when extract(hour from t.at at time zone '${SHIFT_TZ}') between 6 and 17 then 'Day' else 'Night' end,
                $1, $2, t.at
           from (select clock_timestamp() as at) t
         returning ${SHIFT_COLS}`, [ids.length && previous ? previous.id : null, clean(b.note, 500)])).rows[0];
      let moved = [];
      if (ids.length) {
        // The event remembers the shift each one came from (none, for a patient from before the first shift)
        const from = Object.fromEntries((await client.query(
          `select id, shift_id from ir_patients where id = any($1::uuid[]) and not scrubbed for update`, [ids])).rows.map(r => [r.id, r.shift_id]));
        moved = (await client.query(
          `update ir_patients set shift_id = $1, overview_stale = true where id = any($2::uuid[]) and not scrubbed
           returning id, status, procedure_key`, [shift.id, ids])).rows;
        for (const m of moved) {
          await client.query(
            `insert into ir_plan_events (patient_id, status, procedure_key, day_offset, via, from_shift_id, month, at_ct, at_iv, at_tag)
             values ($1, $2, $3, null, 'carry_over', $4, $5, $6, $7, $8)`,
            [m.id, m.status, m.procedure_key, from[m.id], S.monthOf(shift.shift_date), ...S.sealAt(S.nowIso())]);
        }
      }
      return { shift, moved: moved.length };
    });
    console.log(`[ir] shift started: carried=${out.moved} offered=${ids.length} previous=${previous ? 'yes' : 'none'}`);
    res.json({ shift: shiftOut(out.shift), carried: out.moved, patients: await patientRows() });
  }));

  // ============ Procedures ============

  router.get('/procedures', route('procedures', async (req, res) => {
    res.json({ procedures: S.rankProcedures(await loadProcedures(), req.query.q) });
  }));
  router.post('/procedures', route('procedure add', async (req, res) => {
    const procedures = await loadProcedures();
    const before = procedures.length;
    const row = await ensureProcedure(procedures, req.body && req.body.name);
    if (!row) throw bad('Enter the procedure name.');
    res.json({ procedure: row, created: procedures.length > before });
  }));
  // Set what a custom procedure lacks: bleeding risk, antibiotic entry, consent
  // wording. Built-in rows are the guideline reference and are not editable.
  router.put('/procedures/:key', route('procedure save', async (req, res) => {
    const row = await db.one(`select ${PROC_COLS} from ir_procedures where key = $1`, [req.params.key]);
    if (!row) throw notFound('Procedure not found');
    if (!row.custom) throw bad('Built-in procedures follow the guideline reference and cannot be edited.');
    const b = req.body || {};
    const sub = (o, keys, max) => Object.fromEntries(keys.map(k => [k, clean((o || {})[k], max)]));
    const next = {
      short_name: clean(b.short_name, 80) || row.short_name,
      bleeding_risk: b.bleeding_risk === 'low' || b.bleeding_risk === 'high' ? b.bleeding_risk : null,
      suggested_cpt: clean(b.suggested_cpt, 80),
      default_sedation: S.SEDATIONS.includes(b.default_sedation) ? b.default_sedation : 'Moderate',
      abx: { k: ['yes', 'no', 'cond', 'na'].includes((b.abx || {}).k) ? b.abx.k : 'na', ...sub(b.abx, ['agent', 'note'], 400) },
      consent: sub(b.consent, ['proc', 'purpose', 'benefit', 'chance', 'risks', 'options'], 600),
      brief_op: {
        findings: clean((b.brief_op || {}).findings, 1000), recontact_for: clean((b.brief_op || {}).recontact_for, 300),
        post_plan: (Array.isArray((b.brief_op || {}).post_plan) ? b.brief_op.post_plan : []).map(t => clean(t, 300)).filter(Boolean).slice(0, 12)
      }
    };
    // This wording rides in prompts, so it is held to the outbound standard
    const types = Object.keys(scrub.patternScrub(JSON.stringify(next)).counts);
    if (types.length) throw bad(`Procedure wording is sent with IR requests, so it can't contain identifiers — found something that looks like: ${types.join(', ')}.`);
    const saved = await db.one(
      `update ir_procedures set short_name = $2, bleeding_risk = $3, suggested_cpt = $4, default_sedation = $5,
              abx = $6::jsonb, consent = $7::jsonb, brief_op = $8::jsonb
        where key = $1 returning ${PROC_COLS}`,
      [row.key, next.short_name, next.bleeding_risk, next.suggested_cpt, next.default_sedation,
       JSON.stringify(next.abx), JSON.stringify(next.consent), JSON.stringify(next.brief_op)]);
    await db.tx(client => Promise.all([
      client.query(`update ir_patients set overview_stale = true where procedure_key = $1`, [row.key]),
      client.query(`update ir_note_drafts set stale = true where patient_id in (select id from ir_patients where procedure_key = $1)`, [row.key])
    ]));
    res.json({ procedure: saved });
  }));

  // ============ Add patient and File ============

  // "Whitlock, Marian" / "Marian Whitlock" / "Dr. …" → { last, first }
  function parseName(text) {
    const t = String(text || '').replace(/\s+/g, ' ').trim().replace(/^(?:Mr|Mrs|Ms|Miss|Dr)\.?\s+/i, '');
    if (!t || /[\[\]]/.test(t)) return { last: '', first: '' };
    if (t.includes(',')) {
      const [last, rest] = t.split(',').map(x => x.trim());
      return { last, first: (rest || '').split(' ')[0] || '' };
    }
    const w = t.split(' ');
    return w.length === 1 ? { last: w[0], first: '' } : { last: w[w.length - 1], first: w[0] };
  }
  const attendingName = text => {
    const t = String(text || '').replace(/^(?:Dr\.?|Doctor)\s+/i, '').replace(/,?\s*(?:MD|DO)\.?$/i, '').trim();
    return !t || /[\[\]]/.test(t) ? '' : t.split(/\s+/).pop().slice(0, 60);
  };
  // Narrative fields: when a paste's redaction could not be verified these
  // are sealed whole rather than stored readable
  const NARRATIVE = ['loc', 'service', 'reason', 'cc', 'hpi', 'ask', 'hx', 'dx', 'assessment'];
  function failClosed(ex, state) {
    const w = t => S.wholeToken(t, state);
    for (const k of NARRATIVE) ex.fields[k] = w(ex.fields[k]);
    for (const k of Object.keys(ex.fields.exam)) if (k !== 'source') ex.fields.exam[k] = w(ex.fields.exam[k]);
    ex.fields.imaging = ex.fields.imaging.map(i => ({ study: i.study, date: i.date, finding: w(i.finding) }));
    ex.fields.contact = S.mapStrings(ex.fields.contact, w);
    ex.fields.flags = ex.fields.flags.map(w);
    ex.fields.conflicts = ex.fields.conflicts.map(w);
    ex.plan.comment = w(ex.plan.comment);
    return ex;
  }

  // What the resident typed in the Add patient dialog. Both optional.
  function typedIdent(b) {
    const nameText = clean(b && b.name, 120).replace(/\s+/g, ' '), mrnText = clean(b && b.mrn, 40);
    const mrn = S.normMrn(mrnText);
    if (mrnText && (mrn.length < 4 || mrn.length > 12)) throw bad('Enter the MRN as digits.');
    if (/[\[\]]/.test(nameText)) throw bad('A name cannot contain brackets.');
    return { nameText, name: parseName(nameText), mrn };
  }
  // The identifiers already held for a patient, for the redaction step: they
  // are tokenized in the paste whether or not the pattern and model passes
  // would have found them.
  function knownOf(ident, typed) {
    const out = [];
    const add = (type, value) => { if (value) out.push({ type, value }); };
    for (const n of [ident ? nameParts(ident) : null, typed ? typed.name : null]) {
      if (!n) continue;
      if (n.last && n.first) { add('NAME', `${n.last}, ${n.first}`); add('NAME', `${n.first} ${n.last}`); }
      add('NAME', n.last); add('NAME', n.first);
    }
    if (typed) add('NAME', typed.nameText);
    add('MRN', ident && ident.mrn); add('MRN', typed && typed.mrn);
    return out;
  }
  // MRNs a paste carries, read without a model: the one written after "MRN",
  // and the patients on file whose MRN appears anywhere in it.
  const labelledMrn = text => {
    const m = S.normMrn((/\bMRN\s*[:#]?\s*(\d[\d -]{4,14}\d)/i.exec(text) || [])[1]);
    return m.length >= 6 && m.length <= 10 ? m : '';
  };
  async function patientsByMrnIn(text) {
    const runs = new Set(text.match(/(?<!\d)\d{6,10}(?!\d)/g) || []);
    const labelled = labelledMrn(text);
    if (labelled) runs.add(labelled);
    if (!runs.size) return [];
    const hashes = [...runs].slice(0, 400).map(S.mrnHash).filter(Boolean);
    return (await db.many(`select * from ir_patients where mrn_hash = any($1::text[]) and not scrubbed`, [hashes])).map(opened);
  }
  const byMrn = async mrn => {
    const row = mrn ? await db.one(`select * from ir_patients where mrn_hash = $1 and not scrubbed`, [S.mrnHash(mrn)]) : null;
    return row ? opened(row) : null;
  };

  // Add patient and File, one path.
  //   targetId — File from a rail card: the paste goes to THAT patient. If it
  //              carries the MRN of a different patient on file (and not this
  //              one's), nothing is filed and the caller is asked; `force`
  //              files it here anyway.
  //   otherwise — Add patient: a typed MRN, or failing that an MRN in the
  //              paste, that is already on file opens that patient; anything
  //              else starts a new one. `text` may be empty (no model call).
  // What was typed wins over what the model reads from the paste.
  async function fileText({ text, today, typed, targetId, force }) {
    const t0 = Date.now();
    const explicit = !!targetId;

    // 1. Who is it? Resolved here, before anything leaves — never by a model
    const inPaste = text ? await patientsByMrnIn(text) : [];
    const pasteMrn = text ? labelledMrn(text) : '';
    let target = null;
    if (explicit) {
      target = await openPatient(targetId);
      if (target.row.scrubbed) throw bad('This patient has been de-identified and takes no new data.');
      const other = inPaste.find(o => o.row.id !== target.row.id);
      if (other && !force && !inPaste.some(o => o.row.id === target.row.id)) {
        return { conflict: { other: { id: other.row.id, name: displayName(other) }, target: { id: target.row.id, name: displayName(target) } } };
      }
    } else if (typed.mrn) {
      target = await byMrn(typed.mrn);
    } else {
      target = inPaste.find(o => pasteMrn && S.normMrn(o.ident && o.ident.mrn) === pasteMrn) || (inPaste.length === 1 ? inPaste[0] : null);
    }

    // 2. Redact — the typed identifiers and those on file go in as known —
    //    then sort + extract + read the plan in one model call
    const known = [...knownOf(target && target.ident, typed), ...inPaste.flatMap(o => knownOf(o.ident))];
    const red = text ? await irRedact({ paste: text }, undefined, known) : { texts: { paste: '' }, map: {}, ok: true };
    const procedures = await loadProcedures();
    let ex = S.parseFile({});
    let model = null, unparsed = false;
    if (text) {
      try {
        const out = await irModelCall({
          system: S.FILE_SYSTEM, message: S.buildFilePayload({ paste: red.texts.paste, procedures }),
          redactionOk: red.ok, label: 'ir_file', maxTokens: 6000, schema: S.FILE_SCHEMA, effort: 'low'
        });
        model = out.model;
        ex = S.parseFile(parseModelJson(out.text));
      } catch (e) {
        if (e.isRefusal) throw e;
        // The paste is still stored; only the structured read is missing
        unparsed = true;
        console.warn(`[ir] file: extraction unavailable, storing the source only: ${e.code || e.status || e.name}`);
      }
    }

    // 3. What the paste says about identity (restored from the map, server-side)
    const rawOf = t => S.restore(t, red.map);
    let exMrn = S.normMrn(rawOf(ex.patient.mrn));
    if (exMrn.length < 6 || exMrn.length > 10) exMrn = pasteMrn;
    const exName = parseName(rawOf(ex.patient.name));
    // An MRN only the model could read (several on file in one paste, or an odd format)
    if (!target && !explicit && !typed.mrn && exMrn) target = await byMrn(exMrn);
    const isNew = !target;

    // 4. Everything from this request moves into the patient's token space
    const state = scrub.newRedaction(target ? target.map || {} : {});
    const into = t => S.rebase(t, red.map, state);
    ex = S.mapStrings(ex, into);
    if (!red.ok) ex = failClosed(ex, state);
    const stored = red.ok ? into(red.texts.paste) : S.wholeToken(text, state);

    // 5. Plan
    const row = target ? target.row : null;
    const shift = await currentShift();
    const plan = {
      status: row ? row.status : 'indeterminate', outpatient: row ? row.outpatient : false,
      procedure_key: row ? row.procedure_key : null, sedation: row ? row.sedation : 'Moderate',
      attending: row ? row.attending : '', consented: row ? row.consented : false
    };
    const merged = S.mergeFacts(target ? target.facts : S.emptyFacts(), ex);
    const facts = merged.facts;
    const changes = [];
    const say = (label, value) => changes.push(value ? `${label}: ${value}` : label);
    if (isNew) say('New patient started');
    // Adding or filing puts the patient on the list that is running
    const joinShift = shift && (!row || !sameShift(row.shift_id, shift.id));
    if (joinShift && row) say('Added to the current shift');
    let procChanged = false;
    const before = JSON.stringify([plan.status, plan.procedure_key, facts.plan.date]);
    if (ex.plan.procedure) {
      const proc = await ensureProcedure(procedures, rawOf(ex.plan.procedure));
      if (proc && proc.key !== plan.procedure_key) {
        plan.procedure_key = proc.key; plan.sedation = proc.default_sedation; procChanged = true;
        if (!facts.ask) facts.ask = proc.name.charAt(0).toLowerCase() + proc.name.slice(1);
        say('Procedure', proc.short_name + (proc.custom && !proc.bleeding_risk ? ' (added to your procedure list)' : ''));
      }
    }
    const planDate = S.resolvePlanDate(S.restore(ex.plan.date, state.map), today);
    let status = ex.plan.status;
    if (!status && planDate) status = 'ready';
    if (status === 'ready' && !planDate && !facts.plan.date) status = 'pending';
    if (status) {
      plan.outpatient = status === 'signed_off' ? ex.plan.outpatient : false;
      if (status !== plan.status || isNew) say('Status', S.STATUS_LABEL[status] + (plan.outpatient ? ' (outpatient)' : ''));
      plan.status = status;
    }
    if (planDate && S.restore(facts.plan.date, state.map) !== planDate) { facts.plan.date = scrub.tokenFor(state, 'DATE', planDate); say('Date', planDate); }
    if (ex.plan.sedation && ex.plan.sedation !== plan.sedation) { plan.sedation = ex.plan.sedation; say('Sedation', ex.plan.sedation); }
    const att = attendingName(S.restore(ex.plan.attending, state.map));
    if (att && att !== plan.attending) { plan.attending = att; say('Attending', 'Dr. ' + att); }
    if (ex.plan.consented !== null && ex.plan.consented !== plan.consented) { plan.consented = ex.plan.consented; say(ex.plan.consented ? 'Consent obtained' : 'Consent still needed'); }
    if (ex.plan.comment && ex.plan.comment !== facts.plan.comment) { facts.plan.comment = ex.plan.comment; say('Plan note', S.restore(ex.plan.comment, state.map)); }
    const planMoved = before !== JSON.stringify([plan.status, plan.procedure_key, facts.plan.date]);

    // What changed, in words (restored for the screen only)
    const R = t => S.restore(t, state.map);
    const shown = {
      'Age and sex': () => [facts.age, facts.sex].filter(Boolean).join(' '),
      'Location': () => R(facts.loc), 'Service': () => R(facts.service),
      'Labs': () => { const l = facts.labs; return `${[['WBC', l.wbc], ['Hgb', l.hgb], ['platelets', l.plt], ['Cr', l.cr], ['K', l.k]].filter(e => e[1]).map(e => e.join(' ')).join(', ')}${l.date ? ` (${R(l.date)})` : ''}`; },
      'INR': () => `${facts.labs.inr}${facts.labs.inr_date ? ` (${R(facts.labs.inr_date)})` : ''}`,
      'Blood thinners': () => facts.meds.join(', '),
      'Capacity to consent': () => facts.capacity,
      'Consent contact': () => R([facts.contact.rel, facts.contact.name, facts.contact.phone].filter(Boolean).join(' '))
    };
    for (const label of merged.changed) say(label, shown[label] ? shown[label]() : '');

    // 6. Identifiers: one encrypted copy. On file first, then typed, then read
    //    from the paste — so a typed name or MRN always beats the model's.
    const identBefore = target ? target.ident || {} : {};
    const sources = [nameParts(identBefore), typed.name, exName];
    const last = (sources.find(n => n.last) || {}).last || '';
    const firstOf = sources.find(n => n.first && (!n.last || !last || S.normName(n.last) === S.normName(last)));
    let mrn = identBefore.mrn || typed.mrn || '';
    // An MRN read from the paste is adopted only if nobody else on file has it
    if (!mrn && exMrn && !inPaste.some(o => S.normMrn(o.ident && o.ident.mrn) === exMrn) && !(await byMrn(exMrn))) mrn = exMrn;
    // A paste that names a different MRN is filed anyway, and says so on the status card
    const digits = text.replace(/\D+/g, ' ');
    const others = mrn && !(' ' + digits + ' ').includes(' ' + mrn + ' ')
      ? [...new Set([exMrn, pasteMrn, ...inPaste.map(o => S.normMrn(o.ident && o.ident.mrn))])].filter(m => m && m !== mrn) : [];
    const mrnNotes = [...new Set([...(Array.isArray(identBefore.mrn_notes) ? identBefore.mrn_notes : []), ...others])].slice(-5);
    if (others.length) say('The paste carries a different MRN', others.join(', '));
    if (text && !changes.length) say(unparsed ? 'Stored as source text. The structured read was unavailable — file it again to retry.' : 'Stored as source text. No structured fields found.');
    const ident = {
      name: { last, first: firstOf ? firstOf.first : '' },
      mrn,
      dob: identBefore.dob || rawOf(ex.patient.dob) || '',
      sex: identBefore.sex || ex.patient.sex || facts.sex || '',
      accession: identBefore.accession || rawOf(ex.patient.accession) || '',
      consulted: identBefore.consulted || today,          // the consult date; only its month is stored in the clear
      ...(mrnNotes.length ? { mrn_notes: mrnNotes } : {})
    };
    for (const k of ['dob', 'accession']) if (/[\[\]]/.test(ident[k])) ident[k] = identBefore[k] || '';
    const sealedIdent = S.encryptJson(ident);

    // 7. Store
    const id = await db.tx(async client => {
      let pid = target ? target.row.id : null;
      const cols = [plan.status, plan.outpatient, plan.procedure_key, plan.sedation, plan.attending, plan.consented,
        JSON.stringify(facts), sealedIdent.ct, sealedIdent.iv, sealedIdent.tag, ...S.sealMap(state.map),
        S.mrnHash(ident.mrn), S.nameHash(ident.name.last)];
      if (pid) {
        await client.query(
          `update ir_patients set status = $2, outpatient = $3, procedure_key = $4, sedation = $5, attending = $6, consented = $7,
                  facts = $8::jsonb, ident_ct = $9, ident_iv = $10, ident_tag = $11, map_ct = $12, map_iv = $13, map_tag = $14,
                  mrn_hash = $15, name_hash = $16, overview_stale = overview_stale or $17, opened_seq = nextval('ir_touch_seq')
            where id = $1`, [pid, ...cols, !!text]);
      } else {
        pid = (await client.query(
          `insert into ir_patients (record_no, status, outpatient, procedure_key, sedation, attending, consented, facts,
                  ident_ct, ident_iv, ident_tag, map_ct, map_iv, map_tag, mrn_hash, name_hash, key_version, consult_month)
           values ('IR-' || lpad(nextval('ir_record_seq')::text, 4, '0'), $1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
           returning id`, [...cols, S.KEY_VERSION, S.monthOf(ident.consulted)])).rows[0].id;
      }
      if (joinShift) await client.query(`update ir_patients set shift_id = $2 where id = $1`, [pid, shift.id]);
      // Adding or filing counts as opening: the time is kept encrypted, like every other time on a patient row
      await client.query(`update ir_patients set opened_ct = $2, opened_iv = $3, opened_tag = $4 where id = $1`, [pid, ...S.sealAt(S.nowIso())]);
      if (text) {
        await client.query(
          `insert into ir_inputs (patient_id, slot, text_redacted, map_ct, map_iv, map_tag, id_counts, chars, month)
           values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)`,
          [pid, ex.slot, stored, ...S.sealMap(S.pruneMap(stored, state.map), { at: S.nowIso() }), JSON.stringify(S.tokenCounts(red.texts.paste)), text.length, S.monthOf(today)]);
        await client.query(`update ir_note_drafts set stale = true where patient_id = $1`, [pid]);
      }
      if (planMoved || isNew) await planEvent(client, pid, plan.status, plan.procedure_key, facts.plan.date, state.map, ident.consulted, text ? 'paste' : 'added', today);
      return pid;
    });
    if (procChanged) await bumpProcedure(plan.procedure_key);
    const caseMessage = text ? await syncCase(id, today) : '';

    const counts = S.tokenCounts(red.texts.paste);
    // Counts and ids only
    console.log(`[ir] ${text ? 'filed' : 'added'}: record=${isNew ? 'new' : 'existing'} via=${explicit ? 'card' : 'add'} typed=${(typed.nameText ? 1 : 0) + (typed.mrn ? 1 : 0)} slot=${text ? ex.slot : 'none'} chars=${text.length} tokens=${JSON.stringify(counts)} redaction_ok=${red.ok} model=${model || 'none'} ms=${Date.now() - t0}`);
    const patient = await patientDetail(id);
    return {
      patient_id: id, is_new: isNew, patient,
      // An Add that landed on a patient already on file: said instead of making a second record
      ...(!isNew && !explicit ? { added_to: patient.name.display } : {}),
      ...(text ? { filed: {
        who: patient.name.display, record_no: patient.record_no, slot: ex.slot, slot_label: S.SLOT_LABEL[ex.slot] || ex.slot,
        identifiers: Object.values(counts).reduce((a, b) => a + b, 0), changes,
        received: red.texts.paste, model_name: modelDisplayName(model), ...(caseMessage ? { case_message: caseMessage } : {})
      } } : {})
    };
  }
  const pasteOf = (b, required) => {
    const text = clean(b && b.text, MAX_PASTE_CHARS + 1);
    if (!text && required) throw bad('Nothing to file.');
    if (text.length > MAX_PASTE_CHARS) throw bad('That paste is too long — file it in parts.');
    return text;
  };

  // "+ Add patient": Name, MRN and a paste, each optional. All three blank
  // starts an empty patient, shown by record number.
  router.post('/patients', route('patient add', async (req, res) => {
    const b = req.body || {};
    res.json(await fileText({ text: pasteOf(b, false), today: S.todayKey(b.today), typed: typedIdent(b) }));
  }));
  // File a paste. With patient_id (the card's "File") it goes to that patient;
  // without one it is an Add with only a paste.
  router.post('/file', route('file', async (req, res) => {
    const b = req.body || {};
    if (b.patient_id !== undefined && b.patient_id !== null && !UUID_RE.test(String(b.patient_id))) throw notFound('Patient not found');
    res.json(await fileText({ text: pasteOf(b, true), today: S.todayKey(b.today), typed: typedIdent(b), targetId: b.patient_id || null, force: b.force === true }));
  }));

  // "Remove patient" on a rail card: off the current list, and nothing else.
  // Every row stays — Workbook, Case log, pastes, notes — and the patient is
  // offered under "Earlier patients" by Start New Shift, and comes back when
  // a paste or an Add matches their MRN. Before the first shift the list is
  // "everyone", so the first removal starts that list: the others move onto
  // it and this patient does not.
  router.post('/patients/:id/remove', route('patient remove', async (req, res) => {
    const o = await openPatient(req.params.id);
    const today = S.todayKey(req.body && req.body.today);
    const previous = await currentShift();
    if (previous && !sameShift(o.row.shift_id, previous.id)) throw bad('This patient is not on the current list.');
    await db.tx(async client => {
      if (!previous) {
        const shift = (await client.query(
          `insert into ir_shifts (shift_date, shift_type, carried_from_shift_id, note, started_at)
           select (t.at at time zone '${SHIFT_TZ}')::date,
                  case when extract(hour from t.at at time zone '${SHIFT_TZ}') between 6 and 17 then 'Day' else 'Night' end,
                  null, '', t.at
             from (select clock_timestamp() as at) t
           returning id`)).rows[0];
        await client.query(`update ir_patients set shift_id = $1 where id <> $2 and not scrubbed`, [shift.id, o.row.id]);
      }
      await client.query(`update ir_patients set shift_id = null where id = $1`, [o.row.id]);
      await client.query(
        `insert into ir_plan_events (patient_id, status, procedure_key, day_offset, via, from_shift_id, month, at_ct, at_iv, at_tag)
         values ($1, $2, $3, null, 'removed', $4, $5, $6, $7, $8)`,
        [o.row.id, o.row.status, o.row.procedure_key, o.row.scrubbed || !previous ? null : previous.id, S.monthOf(today), ...S.sealAt(S.nowIso())]);
    });
    console.log(`[ir] removed from the list: ${o.row.record_no} first_list=${previous ? 'no' : 'yes'}`);
    res.json({ removed: true, record_no: o.row.record_no, patients: await patientRows(), shift: shiftOut(await currentShift()) });
  }));

  // ============ Plan by hand: status buttons, check marks, the adjust form ============

  // Ticking both "Procedure complete" and "I scrubbed in" logs the case;
  // unticking removes it unless it has reflections.
  async function syncCase(patientId, today) {
    const o = await openPatient(patientId);
    const existing = await db.one(`select id, went, learned from ir_case_log where patient_id = $1`, [patientId]);
    if (o.row.complete && o.row.scrubbed_in) {
      if (existing) return '';
      const procedures = await loadProcedures();
      const proc = procOf(procedures, o.row.procedure_key);
      const dateKey = ir.dateKey(S.restore(o.facts.plan.date, o.map) || '') || today;
      const last = await db.one(`select site from ir_case_log where site <> '' order by id desc limit 1`);
      // The case date goes into the row's encrypted blob; only its month is stored in the clear
      await db.query(
        `insert into ir_case_log (patient_id, case_month, procedure_key, procedure_name, cpt, attending, site, patient_type, source, map_ct, map_iv, map_tag)
         values ($1, $2, $3, $4, $5, $6, $7, $8, 'from_patient', $9, $10, $11) on conflict (patient_id) do nothing`,
        [patientId, S.monthOf(dateKey), proc.key, proc.key ? proc.name : 'Procedure not set', proc.suggested_cpt || '', o.row.attending || '',
         last ? last.site : '', Number(o.facts.age) < 18 && o.facts.age !== '' ? 'Pediatric' : 'Adult', ...S.sealMap({}, { date: S.usDate(dateKey) })]);
      await bumpProcedure(proc.key);
      return 'Added to Case log';
    }
    if (!existing) return '';
    if (!existing.went && !existing.learned) {
      await db.query(`delete from ir_case_log where id = $1`, [existing.id]);
      return 'Removed from Case log';
    }
    return 'Kept in Case log because it has notes';
  }

  router.put('/patients/:id', route('plan save', async (req, res) => {
    const o = await openPatient(req.params.id);
    if (o.row.scrubbed) throw bad('This patient has been de-identified and can no longer be changed.');
    const b = req.body || {};
    const today = S.todayKey(b.today);
    const via = b.via === 'status_button' ? 'status_button' : 'by_hand';
    const state = scrub.newRedaction(o.map || {});
    const facts = o.facts;
    const next = { status: o.row.status, outpatient: o.row.outpatient, procedure_key: o.row.procedure_key, sedation: o.row.sedation,
      attending: o.row.attending, consented: o.row.consented, complete: o.row.complete, scrubbed_in: o.row.scrubbed_in };
    const before = JSON.stringify([next.status, next.procedure_key, facts.plan.date]);
    let procChanged = false;

    if (b.status !== undefined) {
      if (!S.STATUSES.includes(b.status)) throw bad('Unknown status');
      if (b.status !== next.status) { next.status = b.status; if (b.status !== 'signed_off') next.outpatient = false; }
    }
    if (typeof b.outpatient === 'boolean') next.outpatient = b.outpatient && next.status === 'signed_off';
    if (b.procedure_key !== undefined || b.procedure_name !== undefined) {
      const procedures = await loadProcedures();
      const proc = b.procedure_key ? procedures.find(x => x.key === b.procedure_key) : await ensureProcedure(procedures, b.procedure_name);
      if (!proc) throw bad('Unknown procedure');
      if (proc.key !== next.procedure_key) {
        next.procedure_key = proc.key; next.sedation = proc.default_sedation; procChanged = true;
        if (!facts.ask) facts.ask = proc.name.charAt(0).toLowerCase() + proc.name.slice(1);
      }
    }
    if (b.date !== undefined) {
      const typed = clean(b.date, 40);
      const date = typed ? S.resolvePlanDate(typed, today) : '';
      if (typed && !date) throw bad('Enter the date as MM/DD/YYYY.');
      facts.plan.date = date ? scrub.tokenFor(state, 'DATE', date) : '';
    }
    if (b.sedation !== undefined) {
      if (!S.SEDATIONS.includes(b.sedation)) throw bad('Unknown sedation level');
      next.sedation = b.sedation;
    }
    if (b.attending !== undefined) next.attending = attendingName(clean(b.attending, 80));
    if (b.comment !== undefined) facts.plan.comment = await sealText(clean(b.comment, MAX_SHORT_CHARS), state);
    for (const k of ['consented', 'complete', 'scrubbed_in']) if (typeof b[k] === 'boolean') next[k] = b[k];

    const planMoved = before !== JSON.stringify([next.status, next.procedure_key, facts.plan.date]);
    // "Dismiss" on the different-MRN note: only the identifier blob changes
    if (b.dismiss_mrn_note === true && o.ident) {
      const { mrn_notes: dropped, ...ident } = o.ident;
      const sealed = S.encryptJson(ident);
      await db.query(`update ir_patients set ident_ct = $2, ident_iv = $3, ident_tag = $4 where id = $1`, [o.row.id, sealed.ct, sealed.iv, sealed.tag]);
      return res.json({ patient: await patientDetail(o.row.id) });
    }
    await db.tx(async client => {
      await client.query(
        `update ir_patients set status = $2, outpatient = $3, procedure_key = $4, sedation = $5, attending = $6, consented = $7,
                complete = $8, scrubbed_in = $9, facts = $10::jsonb, map_ct = $11, map_iv = $12, map_tag = $13
          where id = $1`,
        [o.row.id, next.status, next.outpatient, next.procedure_key, next.sedation, next.attending, next.consented,
         next.complete, next.scrubbed_in, JSON.stringify(facts), ...S.sealMap(state.map)]);
      if (planMoved) await planEvent(client, o.row.id, next.status, next.procedure_key, facts.plan.date, state.map, o.ident && o.ident.consulted, via, today);
      await markStale(client, o.row.id);
    });
    if (procChanged) await bumpProcedure(next.procedure_key);
    const message = (typeof b.complete === 'boolean' || typeof b.scrubbed_in === 'boolean') ? await syncCase(o.row.id, today) : '';
    res.json({ patient: await patientDetail(o.row.id), ...(message ? { message } : {}) });
  }));

  // ============ Overview ============

  // Recent ratings and notes, across patients, so bullets that keep getting
  // marked down stop appearing. Each row comes in through its own map.
  async function recentFeedback(state) {
    const rows = await db.many(
      `select rating, suggestion_redacted, note_redacted, map_ct, map_iv, map_tag from ir_overview_feedback
        where rating is not null order by touched desc limit 24`);
    return rows.map(r => {
      const map = S.openMap(r);
      return { rating: r.rating, text: S.rebase(r.suggestion_redacted, map, state), note: S.rebase(r.note_redacted, map, state) };
    });
  }

  router.post('/patients/:id/overview', route('overview', async (req, res) => {
    const o = await openPatient(req.params.id);
    if (o.row.scrubbed) throw bad('This patient has been de-identified.');
    const [procedures, { ref }] = await Promise.all([loadProcedures(), loadReference()]);
    const proc = procOf(procedures, o.row.procedure_key);
    const state = scrub.newRedaction(o.map || {});
    let block = S.patientBlock(planOf(o.row, o.facts), proc, ref, nameTokens(state, o.ident));
    // A patient carried over from an earlier shift: said as a day offset, never a calendar date
    const from = await carriedFrom(o.row.id);
    if (from) {
      const today = S.todayKey(req.body && req.body.today), n = dayGap(today, from);
      block += `\nShift: carried over from the previous shift (${S.offsetLabel(n, today)}); IR has been following since before today.`;
    }
    const feedback = S.feedbackText(await recentFeedback(state));
    const red = await irRedact({ block, feedback }, state);
    const out = await irModelCall({
      system: S.OVERVIEW_SYSTEM, message: S.buildOverviewPayload({ block: red.texts.block, feedback: red.texts.feedback }),
      redactionOk: red.ok, label: 'ir_overview', maxTokens: 3000, schema: S.OVERVIEW_SCHEMA, effort: 'low'
    });
    let bullets = S.parseOverview(parseModelJson(out.text));
    // Unverified redaction: the bullets may quote something the patterns
    // missed, so each is sealed whole (still readable on screen)
    if (!red.ok) bullets = bullets.map(b => ({ ...b, text: S.wholeToken(S.restore(b.text, state.map), state) }));
    await db.query(
      `update ir_patients set overview = $2::jsonb, overview_built = true, overview_stale = false,
              map_ct = $3, map_iv = $4, map_tag = $5 where id = $1`,
      [o.row.id, JSON.stringify(bullets), ...S.sealMap(state.map)]);
    res.json({ patient: await patientDetail(o.row.id) });
  }));

  // Rate a suggested bullet, leave a note on it, or mark it read. The note is
  // stored and never changes the bullet.
  router.put('/patients/:id/overview-feedback', route('feedback', async (req, res) => {
    const o = await openPatient(req.params.id);
    if (o.row.scrubbed) throw bad('This patient has been de-identified.');
    const b = req.body || {};
    const bullet = (o.row.overview || []).find(x => x.hash === b.hash);
    if (!bullet) throw notFound('That suggestion is no longer on this patient.');
    const state = scrub.newRedaction(o.map || {});
    const existing = await db.one(
      `select rating, note_redacted, read, map_ct, map_iv, map_tag from ir_overview_feedback where patient_id = $1 and suggestion_hash = $2`,
      [o.row.id, bullet.hash]);
    const rating = b.rating === undefined ? (existing ? existing.rating : null) : (b.rating === 'up' || b.rating === 'down' ? b.rating : null);
    const read = typeof b.read === 'boolean' ? b.read : !!(existing && existing.read);
    let note = existing ? S.rebase(existing.note_redacted, S.openMap(existing), state) : '';
    if (b.note !== undefined) note = await sealText(clean(b.note, MAX_SHORT_CHARS), state);
    await db.query(
      `insert into ir_overview_feedback (patient_id, kind, suggestion_redacted, suggestion_hash, rating, note_redacted, read, map_ct, map_iv, map_tag, month)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       on conflict (patient_id, suggestion_hash) do update set
         kind = excluded.kind, suggestion_redacted = excluded.suggestion_redacted, rating = excluded.rating,
         note_redacted = excluded.note_redacted, read = excluded.read,
         map_ct = excluded.map_ct, map_iv = excluded.map_iv, map_tag = excluded.map_tag, month = excluded.month,
         touched = nextval('ir_touch_seq')`,
      [o.row.id, bullet.kind, bullet.text, bullet.hash, rating, note, read,
       ...S.sealMap(S.pruneMap([bullet.text, note], state.map), { at: S.nowIso() }), S.monthOf(S.todayKey(b.today))]);
    res.json({ feedback: { hash: bullet.hash, rating: rating || '', note: S.restore(note, state.map), read } });
  }));

  // The resident's own bullets
  router.post('/patients/:id/notes', route('note add', async (req, res) => {
    const o = await openPatient(req.params.id);
    if (o.row.scrubbed) throw bad('This patient has been de-identified.');
    const text = clean(req.body && req.body.text, MAX_SHORT_CHARS);
    if (!text) throw bad('The note is empty.');
    const state = scrub.newRedaction(o.map || {});
    const sealed = await sealText(text, state);
    const row = await db.one(
      `insert into ir_overview_notes (patient_id, text_redacted, map_ct, map_iv, map_tag, sort_order)
       values ($1, $2, $3, $4, $5, coalesce((select max(sort_order) + 1 from ir_overview_notes where patient_id = $1), 0))
       returning id`, [o.row.id, sealed, ...S.sealMap(S.pruneMap(sealed, state.map))]);
    res.json({ note: { id: row.id, text } });
  }));
  router.put('/notes/:noteId', route('note save', async (req, res) => {
    const row = await db.one(`select n.id, n.patient_id from ir_overview_notes n where n.id = $1`, [parseInt(req.params.noteId, 10) || 0]);
    if (!row) throw notFound('Note not found');
    const text = clean(req.body && req.body.text, MAX_SHORT_CHARS);
    if (!text) {
      await db.query(`delete from ir_overview_notes where id = $1`, [row.id]);
      return res.json({ deleted: true });
    }
    const o = await openPatient(row.patient_id);
    if (o.row.scrubbed) throw bad('This patient has been de-identified.');
    const state = scrub.newRedaction(o.map || {});
    const sealed = await sealText(text, state);
    await db.query(`update ir_overview_notes set text_redacted = $2, map_ct = $3, map_iv = $4, map_tag = $5 where id = $1`,
      [row.id, sealed, ...S.sealMap(S.pruneMap(sealed, state.map))]);
    res.json({ note: { id: row.id, text } });
  }));
  router.delete('/notes/:noteId', route('note delete', async (req, res) => {
    await db.query(`delete from ir_overview_notes where id = $1`, [parseInt(req.params.noteId, 10) || 0]);
    res.json({ deleted: true });
  }));

  // ============ Outputs: the six notes ============

  const draftOut = (d, map) => ({
    text: S.restore(d.text_redacted, map), edited: d.edited, stale: d.stale,
    to_confirm: (d.to_confirm || []).map(t => S.restore(t, map)), model_name: modelDisplayName(d.model)
  });
  const loadDraft = (id, key) => db.one(`select * from ir_note_drafts where patient_id = $1 and doc_key = $2`, [id, key]);

  // Build one output from the filed data and the plan, through the template
  // engine. A draft that exists is returned as it stands — stale or edited —
  // unless the caller asks to rebuild: nothing is rewritten on its own.
  router.post('/patients/:id/outputs/:key', route('note generation', async (req, res) => {
    const key = req.params.key;
    if (!S.OUTPUT_KEYS.includes(key)) throw notFound('Unknown output');
    const o = await openPatient(req.params.id);
    const existing = await loadDraft(o.row.id, key);
    const rebuild = !!(req.body && req.body.rebuild);
    if (existing && !rebuild) return res.json({ draft: draftOut(existing, S.openMap(existing)), built: false });
    if (o.row.scrubbed) {
      if (existing) return res.json({ draft: draftOut(existing, null), built: false });
      throw bad('This patient has been de-identified.');
    }
    const template = (await getIrTemplates()).find(t => t.key === key);
    if (!template) throw notFound('This output has no template');
    const today = S.todayKey(req.body && req.body.today);
    const [procedures, { ref }, inputs] = await Promise.all([loadProcedures(), loadReference(),
      db.many(`select slot, text_redacted, map_ct, map_iv, map_tag from ir_inputs where patient_id = $1 order by id desc`, [o.row.id])]);
    const proc = procOf(procedures, o.row.procedure_key);
    const state = scrub.newRedaction(o.map || {});
    // Newest pastes first until the budget is spent, then back in filing order
    const sources = [];
    let budget = SOURCE_BUDGET_CHARS;
    for (const i of inputs) {
      const text = S.rebase(i.text_redacted, S.openMap(i), state);
      if (text.length > budget) break;
      budget -= text.length;
      sources.unshift({ slot: i.slot, text });
    }
    const context = [S.patientBlock(planOf(o.row, o.facts), proc, ref, nameTokens(state, o.ident)), '',
      `Today's date: ${scrub.tokenFor(state, 'DATE', S.usDate(today))}`, '', S.procedureWording(proc)].join('\n');
    let redactionOk = true;
    const out = await ir.run({
      template, sources, context,
      instruction: o.row.attending ? `The attending is Dr. ${o.row.attending}.` : ''
    }, {
      redact: async texts => { const r = await irRedact(texts, state); redactionOk = r.ok; return r; },
      complete: r => irModelCall({ ...r, label: 'ir_out_' + key })
    });
    const seal = t => (redactionOk ? S.retoken(t, state.map) : S.wholeToken(t, state));
    const text = seal(out.note);
    const toConfirm = [...(out.to_confirm || []), ...(out.discrepancies || []).map(d => 'Discrepancy: ' + d)].map(seal);
    const row = await db.tx(async client => {
      await savePatientMap(client, o.row.id, state.map);
      return (await client.query(
        `insert into ir_note_drafts (patient_id, doc_key, text_redacted, generated_redacted, to_confirm, map_ct, map_iv, map_tag, edited, stale, template_version, model)
         values ($1, $2, $3, $3, $4::jsonb, $5, $6, $7, false, false, $8, $9)
         on conflict (patient_id, doc_key) do update set
           text_redacted = excluded.text_redacted, generated_redacted = excluded.generated_redacted, to_confirm = excluded.to_confirm,
           map_ct = excluded.map_ct, map_iv = excluded.map_iv, map_tag = excluded.map_tag, edited = false, stale = false,
           template_version = excluded.template_version, model = excluded.model
         returning *`,
        [o.row.id, key, text, JSON.stringify(toConfirm), ...S.sealMap(S.pruneMap([text, ...toConfirm], state.map)),
         template.version || 1, out.model])).rows[0];
    });
    res.json({ draft: draftOut(row, state.map), built: true, fallback: !!out.fallback });
  }));

  // Keep the resident's edits to an output (until they choose to rebuild)
  router.put('/patients/:id/outputs/:key', route('note save', async (req, res) => {
    const key = req.params.key;
    if (!S.OUTPUT_KEYS.includes(key)) throw notFound('Unknown output');
    const o = await openPatient(req.params.id);
    if (o.row.scrubbed) throw bad('This patient has been de-identified.');
    const draft = await loadDraft(o.row.id, key);
    if (!draft) throw notFound('Generate this output first.');
    const text = clean(req.body && req.body.text, MAX_NOTE_CHARS);
    const generated = S.restore(draft.generated_redacted, S.openMap(draft));
    if (text === S.restore(draft.text_redacted, S.openMap(draft))) return res.json({ edited: draft.edited });
    const state = scrub.newRedaction(o.map || {});
    const sealed = await sealText(text, state);
    const gen = S.rebase(draft.generated_redacted, S.openMap(draft), state);
    const tc = (draft.to_confirm || []).map(t => S.rebase(t, S.openMap(draft), state));
    const edited = text !== generated;
    await db.query(
      `update ir_note_drafts set text_redacted = $3, generated_redacted = $4, to_confirm = $5::jsonb, map_ct = $6, map_iv = $7, map_tag = $8,
              edited = $9 where patient_id = $1 and doc_key = $2`,
      [o.row.id, key, sealed, gen, JSON.stringify(tc), ...S.sealMap(S.pruneMap([sealed, gen, ...tc], state.map)), edited]);
    res.json({ edited });
  }));

  // Double-click copies: the text on screen becomes a stored note version
  router.post('/patients/:id/outputs/:key/copy', route('note copy', async (req, res) => {
    const key = req.params.key;
    if (!S.OUTPUT_KEYS.includes(key)) throw notFound('Unknown output');
    const o = await openPatient(req.params.id);
    const text = clean(req.body && req.body.text, MAX_NOTE_CHARS);
    if (!text) throw bad('There is no text to copy.');
    const last = await db.one(
      `select version, text_redacted, map_ct, map_iv, map_tag from ir_note_versions where patient_id = $1 and doc_key = $2 order by version desc limit 1`,
      [o.row.id, key]);
    // Copying the same text twice is one version
    if (last && S.restore(last.text_redacted, S.openMap(last)) === text) return res.json({ version: last.version, stored: false });
    if (o.row.scrubbed) throw bad('This patient has been de-identified.');
    const draft = await loadDraft(o.row.id, key);
    const state = scrub.newRedaction(o.map || {});
    const draftMap = draft ? S.openMap(draft) : null;
    // The draft's own token form when the text is the draft; otherwise seal it
    const sealed = draft && S.restore(draft.text_redacted, draftMap) === text
      ? S.rebase(draft.text_redacted, draftMap, state) : await sealText(text, state);
    const diff = S.linesChanged(draft ? S.restore(draft.generated_redacted, draftMap) : text, text);
    const row = await db.one(
      `insert into ir_note_versions (patient_id, doc_key, version, event, template_version, text_redacted, map_ct, map_iv, map_tag, lines_changed, lines_total, month)
       values ($1, $2, $3, 'copied', $4, $5, $6, $7, $8, $9, $10, $11) returning version`,
      [o.row.id, key, (last ? last.version : 0) + 1, draft ? draft.template_version : null, sealed,
       ...S.sealMap(S.pruneMap(sealed, state.map), { at: S.nowIso() }), diff.changed, diff.total, S.monthOf(S.todayKey(req.body.today))]);
    res.json({ version: row.version, stored: true });
  }));

  // ============ Chat: one thread per patient ============

  router.get('/chat', route('chat load', async (req, res) => {
    const o = await openPatient(req.query.patient_id);
    const rows = await db.many(
      `select id, role, content_redacted, map_ct, map_iv, map_tag from ir_chat_messages
        where patient_id = $1 order by id desc limit 200`, [o.row.id]);
    res.json({ messages: rows.reverse().map(m => ({ id: m.id, role: m.role, content: S.restore(m.content_redacted, S.openMap(m)) })) });
  }));

  router.post('/chat', route('chat', async (req, res) => {
    const t0 = Date.now();
    const o = await openPatient(req.body && req.body.patient_id);
    if (o.row.scrubbed) throw bad('This patient has been de-identified, so there is nothing to ask about.');
    const question = clean(req.body.message, 4000);
    if (!question) throw bad('Type a question.');
    const today = S.todayKey(req.body.today);
    const state = scrub.newRedaction(o.map || {});
    const [procedures, { ref }, all, notes, recent, history, blurbs] = await Promise.all([
      loadProcedures(), loadReference(),
      db.many(`select * from ir_patients order by length(record_no), record_no`),
      db.many(`select text_redacted, map_ct, map_iv, map_tag from ir_overview_notes where patient_id = $1 order by sort_order, id`, [o.row.id]),
      db.many(`select i.patient_id, i.slot, i.text_redacted, i.map_ct, i.map_iv, i.map_tag from ir_inputs i order by i.id desc limit 5`),
      db.many(`select role, content_redacted, map_ct, map_iv, map_tag from ir_chat_messages where patient_id = $1 order by id desc limit $2`, [o.row.id, CHAT_HISTORY]),
      db.many(`select patient_id, text_redacted, map_ct, map_iv, map_tag from ir_note_drafts where doc_key = 'blurb' and (not stale or edited)`)
    ]);
    // The list and schedule the chat sees are the current shift's, plus the open patient
    const shift = await currentShift();
    const others = all.filter(r => !shift || sameShift(r.shift_id, shift.id) || r.id === o.row.id).map(opened);
    const tokenName = x => (x.ident ? nameTokens(state, x.ident).last_first || x.row.record_no : x.row.record_no);
    // A date leaves as an offset from today; a date that cannot be read stays a token
    const when = (x) => {
      const raw = S.restore(x.facts.plan.date, x.map);
      const n = raw ? S.dayOffset(raw, today) : null;
      return n === null ? (x.facts.plan.date ? S.rebase(x.facts.plan.date, x.map, state) : 'date not set') : S.offsetLabel(n, today);
    };
    const blurbOf = Object.fromEntries(blurbs.map(b => [b.patient_id, b]));
    const schedule = others.filter(x => x.row.status === 'ready' && x.facts.plan.date)
      .map(x => ({ x, n: S.dayOffset(S.restore(x.facts.plan.date, x.map) || '', today) }))
      .sort((a, b) => (a.n === null ? 1e9 : a.n) - (b.n === null ? 1e9 : b.n))
      .map(({ x }) => {
        const proc = procOf(procedures, x.row.procedure_key);
        return `${when(x)}: ${tokenName(x)}, ${proc.name}, ${x.row.sedation}${x.row.sedation === 'Local only' ? '' : ' sedation'}, ${x.row.attending ? 'Dr. ' + x.row.attending : 'attending not set'}, consent ${x.row.consented ? 'obtained' : 'not yet obtained'}${x.row.complete ? ', DONE' : ''}`;
      });
    const list = others.map(x => {
      const proc = procOf(procedures, x.row.procedure_key);
      const b = blurbOf[x.row.id];
      const f = S.mapStrings(x.facts, t => S.rebase(t, x.map, state));
      const brief = b ? S.rebase(b.text_redacted, S.openMap(b), state)
        : `${tokenName(x)} — ${[f.age ? f.age + ' yo' : '', f.hx ? 'w/ ' + f.hx : ''].filter(Boolean).join(' ')}. Plan: ${S.planShort(planOf(x.row, { ...f, plan: { ...f.plan, date: when(x) } }), proc, ref)}`;
      return `[${S.STATUS_LABEL[x.row.status]}${x.row.complete ? ', done' : ''}] ${brief}`;
    });
    const byId = Object.fromEntries(others.map(x => [x.row.id, x]));
    const recentText = recent.filter(r => byId[r.patient_id]).map(r => `--- filed to ${tokenName(byId[r.patient_id])} under ${S.SLOT_LABEL[r.slot] || r.slot}:\n${S.rebase(r.text_redacted, S.openMap(r), state).slice(0, 6000)}`);
    const proc = procOf(procedures, o.row.procedure_key);
    const openBlock = S.patientBlock(planOf(o.row, o.facts), proc, ref, nameTokens(state, o.ident));
    const past = history.reverse().map(m => ({ role: m.role, text: S.rebase(m.content_redacted, S.openMap(m), state) }));

    // One redaction over everything that leaves
    const texts = { question, open: openBlock, schedule: schedule.join('\n'), list: list.join('\n'), recent: recentText.join('\n') };
    notes.forEach((n, i) => { texts['n' + i] = S.rebase(n.text_redacted, S.openMap(n), state); });
    (o.row.overview || []).forEach((b, i) => { texts['b' + i] = b.text; });
    past.forEach((m, i) => { texts['h' + i] = m.text; });
    const red = await irRedact(texts, state);
    const lines = t => (t ? t.split('\n') : []);
    const message = S.buildChatPayload({
      today, open: red.texts.open,
      notes: notes.map((n, i) => red.texts['n' + i]),
      bullets: (o.row.overview || []).map((b, i) => ({ kind: b.kind, text: red.texts['b' + i] })),
      schedule: lines(red.texts.schedule), list: lines(red.texts.list),
      recent: red.texts.recent ? [red.texts.recent] : [],
      // Offsets computed from the originals; the dates themselves stay behind
      dateKey: S.dateKeyLines(state.map, today),
      history: past.map((m, i) => ({ role: m.role, text: red.texts['h' + i] })),
      question: red.texts.question
    });
    const out = await irModelCall({
      system: S.CHAT_SYSTEM + '\n\n' + S.referenceText(ref, procedures), message,
      redactionOk: red.ok, label: 'ir_chat', maxTokens: 2000, effort: 'low'
    });
    // Offsets become dates again here: as text for the screen, as date tokens
    // for the stored copy (an offset is only true on the day it was written)
    const answerTokens = S.expandOffsets(out.text.trim(), today, date => scrub.tokenFor(state, 'DATE', date));
    const answer = S.restore(answerTokens, state.map);
    const seal = (tokenForm, raw) => (red.ok ? tokenForm : S.wholeToken(raw, state));
    const q = seal(red.texts.question, question), a = seal(answerTokens, answer);
    await db.tx(async client => {
      await client.query(
        `insert into ir_chat_messages (patient_id, role, content_redacted, map_ct, map_iv, map_tag)
         values ($1, 'user', $2, $3, $4, $5), ($1, 'assistant', $6, $7, $8, $9)`,
        [o.row.id, q, ...S.sealMap(S.pruneMap(q, state.map)), a, ...S.sealMap(S.pruneMap(a, state.map))]);
    });
    console.log(`[ir] chat: patients=${others.length} history=${past.length} redaction_ok=${red.ok} model=${out.model} ms=${Date.now() - t0}`);
    res.json({ text: answer, model: out.model, model_name: modelDisplayName(out.model), fallback: !!out.fallback, latency_ms: Date.now() - t0 });
  }));

  // ============ Case log ============

  const CASE_COLS = 'id, patient_id, case_month, procedure_key, procedure_name, cpt, attending, role, site, patient_type, source, went, learned, map_ct, map_iv, map_tag';
  // The full case date exists only inside the row's encrypted blob. When it
  // cannot be read (de-identified patient, key gone) the month is what shows.
  const caseOut = c => {
    const map = S.openMap(c), date = S.openExtra(c).date;
    return { id: c.id, patient_id: c.patient_id,
      case_date: date || S.monthLabel(c.case_month), case_month: c.case_month, date_known: !!date,
      procedure_name: c.procedure_name, cpt: c.cpt, attending: c.attending, role: c.role, site: c.site, patient_type: c.patient_type,
      source: c.source, went: S.restore(c.went, map), learned: S.restore(c.learned, map) };
  };
  router.get('/cases', route('case log', async (req, res) => {
    const rows = await db.many(`select ${CASE_COLS} from ir_case_log order by case_month desc, id desc`);
    // Newest first: by the decrypted date where there is one, else by month
    const sortKey = c => (c.date_known ? ir.dateKey(c.case_date) : c.case_month + '-00');
    const cases = rows.map(caseOut).sort((a, b) => sortKey(b).localeCompare(sortKey(a)) || b.id - a.id);
    res.json({ cases, table: S.caseTable(cases) });
  }));
  router.post('/cases', route('case add', async (req, res) => {
    const b = req.body || {};
    const today = S.todayKey(b.today);
    const procedures = await loadProcedures();
    const before = procedures.length;
    const proc = await ensureProcedure(procedures, b.procedure);
    if (!proc) throw bad('Enter the procedure.');
    const typed = clean(b.date, 40);
    const date = typed ? S.resolvePlanDate(typed, today) : S.usDate(today);
    if (!date) throw bad('Enter the date as MM/DD/YYYY.');
    const row = await db.one(
      `insert into ir_case_log (case_month, procedure_key, procedure_name, cpt, attending, role, site, patient_type, source, map_ct, map_iv, map_tag)
       values ($1, $2, $3, $4, $5, $6, $7, $8, 'manual', $9, $10, $11) returning ${CASE_COLS}`,
      [S.monthOf(ir.dateKey(date)), proc.key, proc.name, clean(b.cpt, 80) || proc.suggested_cpt || '', attendingName(clean(b.attending, 80)),
       S.ROLES.includes(b.role) ? b.role : 'First assistant', clean(b.site, 120), b.patient_type === 'Pediatric' ? 'Pediatric' : 'Adult',
       ...S.sealMap({}, { date })]);
    await bumpProcedure(proc.key);
    res.json({ case: caseOut(row), procedure_created: procedures.length > before });
  }));
  // Role and site save at once; the two reflections save as they are typed
  router.put('/cases/:caseId', route('case save', async (req, res) => {
    const c = await db.one(`select ${CASE_COLS} from ir_case_log where id = $1`, [parseInt(req.params.caseId, 10) || 0]);
    if (!c) throw notFound('Case not found');
    const b = req.body || {};
    const map = S.openMap(c);
    const state = scrub.newRedaction(map || {});
    let went = S.rebase(c.went, map, state), learned = S.rebase(c.learned, map, state);
    if (b.went !== undefined) went = await sealText(clean(b.went, MAX_NOTE_CHARS), state);
    if (b.learned !== undefined) learned = await sealText(clean(b.learned, MAX_NOTE_CHARS), state);
    await db.query(
      `update ir_case_log set role = $2, site = $3, went = $4, learned = $5, map_ct = $6, map_iv = $7, map_tag = $8 where id = $1`,
      [c.id, S.ROLES.includes(b.role) ? b.role : c.role, b.site !== undefined ? clean(b.site, 120) : c.site,
       went, learned, ...S.sealMap(S.pruneMap([went, learned], state.map), { date: S.openExtra(c).date || undefined })]);
    res.json({ saved: true });
  }));
  router.delete('/cases/:caseId', route('case delete', async (req, res) => {
    const c = await db.one(`select id, patient_id from ir_case_log where id = $1`, [parseInt(req.params.caseId, 10) || 0]);
    if (!c) return res.json({ deleted: false });
    await db.tx(async client => {
      await client.query(`delete from ir_case_log where id = $1`, [c.id]);
      // Removing a patient's case unticks "I scrubbed in", or it would come straight back
      if (c.patient_id) await client.query(`update ir_patients set scrubbed_in = false where id = $1`, [c.patient_id]);
    });
    res.json({ deleted: true });
  }));

  // ============ Workbook: read-only views over the IR tables ============
  // Stored text is shown AS STORED — token form — and patients by record
  // number, never by name.

  router.get('/workbook', route('workbook', async (req, res) => {
    const [patients, procedures, { ref, sources }, raw, plans, notes, feedback, templates, versions, counts] = await Promise.all([
      db.many(`select p.id, p.record_no, p.status, p.outpatient, p.procedure_key, p.complete, p.scrubbed_in, p.scrubbed, p.consult_month, p.shift_month, p.overview,
                      p.ident_ct, p.ident_iv, p.ident_tag, p.facts->>'service' as service,
                      (select to_char(s.shift_date, 'YYYY-MM-DD') from ir_shifts s where s.id = p.shift_id) as shift_date,
                      (select count(*)::int from ir_inputs i where i.patient_id = p.id) as sources
                 from ir_patients p order by length(p.record_no), p.record_no`),
      loadProcedures(), loadReference(),
      db.many(`select i.month, i.map_ct, i.map_iv, i.map_tag, p.record_no, i.slot, i.chars, i.id_counts, i.text_redacted
                 from ir_inputs i join ir_patients p on p.id = i.patient_id order by i.id desc limit $1`, [WORKBOOK_ROWS]),
      db.many(`select e.month, e.at_ct, e.at_iv, e.at_tag, p.record_no, e.status, e.procedure_key, e.day_offset, e.via
                 from ir_plan_events e join ir_patients p on p.id = e.patient_id order by e.id desc limit $1`, [WORKBOOK_ROWS]),
      db.many(`select n.month, n.map_ct, n.map_iv, n.map_tag, p.record_no, n.doc_key, n.version, n.event, n.template_version, n.lines_changed, n.lines_total, n.text_redacted
                 from ir_note_versions n join ir_patients p on p.id = n.patient_id order by n.id desc limit $1`, [WORKBOOK_ROWS]),
      db.many(`select f.month, f.map_ct, f.map_iv, f.map_tag, p.record_no, f.kind, f.suggestion_redacted, f.rating, f.note_redacted, f.read
                 from ir_overview_feedback f join ir_patients p on p.id = f.patient_id order by f.touched desc limit $1`, [WORKBOOK_ROWS]),
      getIrTemplates(),
      db.many(`select key, version, name, body, style_rules, saved_at from ir_template_versions order by key, version desc`),
      db.one(`select (select count(*)::int from ir_inputs) as raw, (select count(*)::int from ir_note_versions) as notes,
                     (select count(*)::int from ir_overview_feedback) as feedback`)
    ]);
    const short = key => procOf(procedures, key).short_name;
    const docName = Object.fromEntries(S.OUTPUTS);
    // Each row's time is decrypted for the screen; where it cannot be read
    // (de-identified, key gone) `at` is null and the month is what shows.
    // Rows are built field by field so no encrypted column rides along.
    const at = r => S.openExtra(r).at || null;
    res.json({
      counts,
      raw: raw.map(r => ({ at: at(r), month: r.month, record_no: r.record_no, slot: S.SLOT_LABEL[r.slot] || r.slot, chars: r.chars, id_counts: r.id_counts, text_redacted: r.text_redacted })),
      patients: patients.map(p => {
        const proc = procOf(procedures, p.procedure_key);
        const ident = p.scrubbed ? null : S.decryptJson(p.ident_ct, p.ident_iv, p.ident_tag);
        return { id: p.id, record_no: p.record_no, consulted: ident && ident.consulted ? S.usDate(ident.consulted) : '', consult_month: p.consult_month, shift_date: p.shift_date || '', shift_month: p.shift_month || '',
          service: /\[/.test(p.service || '') ? '' : (p.service || ''),
          procedure: proc.short_name, bleeding_risk: proc.bleeding_risk || '', status: p.status, complete: p.complete, scrubbed_in: p.scrubbed_in,
          sources: p.sources, open_items: (p.overview || []).filter(b => b.kind !== 'pending').length, deidentified: p.scrubbed };
      }),
      plans: plans.map(e => ({ at: S.openAt(e), month: e.month, record_no: e.record_no, status: e.status, procedure: short(e.procedure_key), day_offset: e.day_offset, via: e.via })),
      notes: notes.map(n => ({ at: at(n), month: n.month, record_no: n.record_no, doc: docName[n.doc_key] || n.doc_key, version: n.version, event: n.event,
        template_version: n.template_version, lines_changed: n.lines_changed, lines_total: n.lines_total, text_redacted: n.text_redacted })),
      feedback: feedback.map(f => ({ at: at(f), month: f.month, record_no: f.record_no, kind: f.kind, suggestion_redacted: f.suggestion_redacted,
        rating: f.rating, note_redacted: f.note_redacted, read: f.read })),
      procedures,
      templates: templates.map(t => ({ key: t.key, name: t.name, version: t.version || 1, updated_at: t.updated_at, body: t.body, style_rules: t.style_rules,
        history: versions.filter(v => v.key === t.key).map(v => ({ version: v.version, saved_at: v.saved_at, body: v.body, style_rules: v.style_rules })) })),
      reference: ref, reference_sources: sources
    });
  }));

  // The only thing that removes data. The identifier blob (with the consult
  // date), the lookup hashes and every encrypted blob on this patient's rows
  // (maps, case date, row times) go, and so do the links to a dated shift;
  // the token-form text and the months stay.
  router.post('/patients/:id/deidentify', route('de-identify', async (req, res) => {
    const o = await openPatient(req.params.id);
    if (!req.body || req.body.confirm !== o.row.record_no) throw bad(`Confirm by sending the record number (${o.row.record_no}).`);
    const cleared = await db.tx(async client => {
      let n = 0;
      await client.query(
        `update ir_patients set ident_ct = null, ident_iv = null, ident_tag = null, map_ct = null, map_iv = null, map_tag = null,
                mrn_hash = null, name_hash = null, scrubbed = true, opened_ct = null, opened_iv = null, opened_tag = null,
                shift_month = coalesce((select to_char(s.shift_date, 'YYYY-MM') from ir_shifts s where s.id = ir_patients.shift_id), shift_month),
                shift_id = null
          where id = $1`, [o.row.id]);
      // A shift date is a full date, so the patient comes off the shift (they
      // stay in the Workbook and the Case log only) and carry-over history keeps a month.
      await client.query(
        `update ir_plan_events e set from_shift_month = (select to_char(s.shift_date, 'YYYY-MM') from ir_shifts s where s.id = e.from_shift_id),
                from_shift_id = null
          where e.patient_id = $1 and e.from_shift_id is not null`, [o.row.id]);
      // Plan history keeps its month; the encrypted time of each change goes
      await client.query(`update ir_plan_events set at_ct = null, at_iv = null, at_tag = null where patient_id = $1`, [o.row.id]);
      for (const table of ['ir_inputs', 'ir_note_drafts', 'ir_note_versions', 'ir_overview_notes', 'ir_overview_feedback', 'ir_chat_messages', 'ir_case_log']) {
        n += (await client.query(`update ${table} set map_ct = null, map_iv = null, map_tag = null where patient_id = $1 and map_ct is not null`, [o.row.id])).rowCount;
      }
      return n;
    });
    console.log(`[ir] de-identified ${o.row.record_no}: identifiers removed, ${cleared} row maps cleared`);
    res.json({ deidentified: true, record_no: o.row.record_no, rows_cleared: cleared });
  }));

  app.use('/api/ir', router);
};
