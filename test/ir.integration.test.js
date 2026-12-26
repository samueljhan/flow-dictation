// IR workspace against the real server and a throwaway database, with both
// model providers stubbed (see test-support/harness.js). Skipped unless a
// throwaway Postgres is available.
//
// What every subtest is really checking, one way or another:
//   - no identifier reaches a model in ANY new IR call (file, overview, the
//     six outputs, chat) — the stub records every payload
//   - no identifier is readable at rest in an ir_* table
//   - what comes back to the screen is restored
//   - the DR tables do not move
const test = require('node:test');
const assert = require('node:assert/strict');
const harness = require('../test-support/harness');
const irstore = require('../irstore');

const TODAY = '2026-12-26';                       // a Saturday; 12/29 is D+3 (Tue)
// Identifiers in the pastes below. None may reach a model or sit readable in a row.
const IDS = ['Whitlock', 'Marian', '48213377', '04/02/1948', '555-201-8890', 'Ramaswamy', '12/24/2026', '12/29/2026',
  'Karen', '99887766', 'Delacroix', '70551234', 'Nguyen', '31317777'];
const PASTE_HP = `Patient: Whitlock, Marian  MRN: 48213377  DOB 04/02/1948
IR consult for G tube placement, requested by Dr. Ramaswamy. ACC# 99887766
78 yo female with left MCA stroke and dysphagia. On apixaban.
INR 1.2 on 12/24/2026. Patient lacks capacity; daughter Karen Whitlock 555-201-8890 consents.`;

const leaks = text => IDS.filter(id => String(text).includes(id));
// Any full calendar date or timestamp, in either shape ('2026-12' alone is a month and is allowed)
const fullDates = text => String(text).match(/(?<!\d)\d{4}-\d{2}-\d{2}(?!\d)|(?<!\d)\d{1,2}\/\d{1,2}\/\d{2,4}(?!\d)/g) || [];
assert.deepEqual(fullDates('{"at":"2026-12-26T14:03:00+00","m":"2026-12","d":"12/29/2026"}'), ['2026-12-26', '12/29/2026']);
const first = (text, re) => (re.exec(text) || [])[1] || '';

test('IR workspace', { skip: harness.skip }, async t => {
  const h = await harness.start();
  t.after(() => h.stop());
  h.model.names = ['Whitlock, Marian', 'Marian Whitlock', 'Karen Whitlock', 'Delacroix, Jean', 'Nguyen, Bao'];

  // The stub model. It only ever sees redacted text, so what it returns is
  // built from the tokens in front of it — like the real one.
  let fileExtra = () => ({});
  h.model.answer = rec => {
    const sys = rec.system, msg = rec.message;
    if (sys.startsWith('You file pasted chart text')) {
      const paste = msg.split('=== PASTED TEXT ===\n')[1] || '';
      const out = {
        slot: /INR|WBC/.test(paste) && !/consult/i.test(paste) ? 'labs' : 'hp',
        patient: { name: first(paste, /Patient: (\[NAME_\d+\])/), mrn: first(paste, /MRN:? (\[MRN_\d+\])/), dob: first(paste, /DOB (\[DATE_\d+\])/) },
        fields: {
          age: first(paste, /(\d+) yo/), sex: /female/.test(paste) ? 'female' : '',
          hx: /stroke/.test(paste) ? 'left MCA stroke and dysphagia' : '',
          meds_add: /apixaban/.test(paste) ? ['apixaban'] : [],
          labs: { inr: first(paste, /INR ([\d.]+)/), inr_date: first(paste, /INR [\d.]+ on (\[DATE_\d+\])/), plt: first(paste, /platelets (\d+)/) },
          capacity: /lacks capacity/.test(paste) ? 'no' : '',
          contact: { name: first(paste, /daughter (\[NAME_\d+\])/), rel: /daughter/.test(paste) ? 'daughter' : '', phone: first(paste, /(\[PHONE_\d+\])/) }
        },
        plan: /G tube/.test(paste) ? { status: 'pending', procedure: 'gtube' } : {}
      };
      const extra = fileExtra(paste);
      return JSON.stringify({ ...out, ...extra, fields: { ...out.fields, ...(extra.fields || {}) }, plan: { ...out.plan, ...(extra.plan || {}) } });
    }
    if (sys.startsWith('You write the Overview')) {
      const name = first(msg, /Patient name \(Last, First\): (\[NAME_\d+\])/);
      const phone = first(msg, /(\[PHONE_\d+\])/);
      return JSON.stringify({ bullets: [
        { kind: 'pending', text: 'Hold apixaban for 2 doses prior to the procedure.' },
        { kind: 'need', text: `Consent not yet obtained for ${name}; call the daughter at ${phone}.` },
        { kind: 'need', text: 'No attending is set.' }] });
    }
    if (sys.startsWith('You are the assistant inside an interventional radiology')) {
      const name = first(msg, /Patient name \(Last, First\): (\[NAME_\d+\])/);
      return `${name} is scheduled for D+3 (Tue). Consent is still needed.`;
    }
    // The note engine
    const name = first(msg, /Patient name \(First Last\): (\[NAME_\d+\])/);
    const mrn = first(msg, /MRN: (\[MRN_\d+\])/);
    return `===NOTE===\nIR note for ${name} (MRN ${mrn}).\nPlan: G tube.\nAttending: Dr. ***\n===TO CONFIRM===\n- Attending\n===DISCREPANCIES===\nNone`;
  };

  // Everything stored in ir_* tables, as text (bytea shows as hex of ciphertext)
  const IR_TABLES = ['ir_patients', 'ir_inputs', 'ir_plan_events', 'ir_note_drafts', 'ir_note_versions', 'ir_overview_notes',
    'ir_overview_feedback', 'ir_case_log', 'ir_chat_messages'];
  async function atRest() {
    let all = '';
    for (const table of IR_TABLES) all += (await h.db.many(`select row_to_json(x)::text as j from ${table} x`)).map(r => r.j).join('\n');
    return all;
  }
  // What must never be readable in a patient table: an identifier, or a full date
  const restLeaks = async () => { const all = await atRest(); return [...leaks(all), ...fullDates(all)]; };
  const noLeaksToModels = (m, what) => {
    const calls = h.since(m);
    assert.ok(calls.length > 0, `${what}: a model was called`);
    for (const c of calls) assert.deepEqual(leaks(c.system + '\n' + c.message), [], `${what}: identifiers in a ${c.provider} payload`);
    return calls;
  };
  const drBefore = await h.counts(n => !n.startsWith('ir_') && n !== 'api_calls');
  let pid;

  await t.test('IR_KEY missing → every workspace route answers 503 and nothing else runs', async () => {
    const key = process.env.IR_KEY;
    irstore.setKey('');
    try {
      for (const spec of ['GET /api/ir/patients', 'GET /api/ir/workbook', 'GET /api/ir/bootstrap']) {
        const r = await h.api(spec);
        assert.equal(r.status, 503);
        assert.deepEqual(r.body, { error: 'IR storage key not configured' });
      }
      const m = h.mark();
      const r = await h.api('POST /api/ir/file', { text: PASTE_HP, today: TODAY });
      assert.equal(r.status, 503);
      assert.equal(h.since(m).length, 0);
      assert.equal(h.calls.redact.length, m.r);
      assert.equal((await h.counts(n => n === 'ir_patients')).ir_patients, 0);
    } finally { irstore.setKey(key); }
    assert.equal((await h.api('GET /api/ir/patients')).status, 200);
    assert.equal((await h.api('GET /api/ir/patients', undefined, { auth: false })).status, 401);
  });

  await t.test('File it: redacted before the model, routed by MRN, stored as tokens beside encrypted maps', async () => {
    const m = h.mark();
    const r = await h.api('POST /api/ir/file', { text: PASTE_HP, today: TODAY });
    assert.equal(r.status, 200);
    const calls = noLeaksToModels(m, 'file');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].provider, 'claude');             // redaction verified → Claude
    assert.match(calls[0].message, /\[MRN_1\]/);
    pid = r.body.patient_id;
    assert.equal(r.body.is_new, true);

    // The screen gets the real values back
    const p = r.body.patient;
    assert.equal(p.name.display, 'Whitlock, Marian');
    assert.equal(p.mrn, '48213377');
    assert.equal(p.record_no, 'IR-0001');
    assert.equal(p.status, 'pending');
    assert.equal(p.procedure.key, 'gtube');
    assert.equal(p.sedation, 'Moderate');
    assert.equal(p.facts.labs.inr, '1.2');
    assert.equal(p.facts.labs.inr_date, '12/24/2026');
    assert.deepEqual(p.facts.meds, ['apixaban']);
    assert.deepEqual(p.facts.contact, { name: 'Karen Whitlock', rel: 'daughter', phone: '555-201-8890' });
    assert.equal(r.body.filed.slot, 'hp');
    assert.ok(r.body.filed.identifiers >= 6);
    assert.deepEqual(leaks(r.body.filed.received), []);    // "What the model received"
    assert.ok(r.body.filed.changes.some(c => c.startsWith('Procedure: G tube')));
    // Filing reads the paste and nothing more: no Overview, no output is written until asked for
    assert.deepEqual([p.overview.built, p.overview.stale, p.overview.bullets.length, Object.keys(p.drafts).length], [false, true, 0, 0]);

    // At rest: tokens and ciphertext only
    assert.deepEqual(await restLeaks(), []);
    const row = await h.db.one(`select * from ir_patients where id = $1`, [pid]);
    assert.ok(row.ident_ct && row.ident_iv && row.ident_tag && row.map_ct);
    assert.equal(row.key_version, 1);
    assert.equal(row.mrn_hash, irstore.mrnHash('48213377'));
    assert.equal(row.name_hash, irstore.nameHash('Whitlock'));
    assert.deepEqual(irstore.decryptJson(row.ident_ct, row.ident_iv, row.ident_tag),
      { name: { last: 'Whitlock', first: 'Marian' }, mrn: '48213377', dob: '04/02/1948', sex: 'female', accession: '', consulted: TODAY });
    // The consult date is in that blob; the row itself keeps the month and no timestamp
    assert.equal(row.consult_month, '2026-12');
    assert.deepEqual(Object.keys(row).filter(k => /_at$|date/.test(k)), []);
    const input = await h.db.one(`select * from ir_inputs where patient_id = $1`, [pid]);
    assert.match(input.text_redacted, /\[MRN_\d+\]/);
    assert.equal(irstore.restore(input.text_redacted, irstore.openMap(input)), PASTE_HP);   // round trip through encrypt/decrypt
    assert.equal(input.id_counts.MRN, 1);
    assert.equal(input.month, '2026-12');
    assert.match(irstore.openExtra(input).at, /^\d{4}-\d{2}-\d{2}T/);                        // the filing time, only through the key
    assert.match(r.body.patient.sources[0].at, /^\d{4}-\d{2}-\d{2}T/);

    // A paste with the same MRN goes to this patient even though another is "open"
    const other = await h.api('POST /api/ir/file', { text: 'Patient: Delacroix, Jean MRN: 70551234\nIR consult. 61 yo.', today: TODAY });
    assert.equal(other.body.is_new, true);
    assert.equal(other.body.patient.record_no, 'IR-0002');
    const labs = await h.api('POST /api/ir/file', { text: 'MRN: 48213377\nINR 1.4 on 12/24/2026, platelets 210', patient_id: other.body.patient_id, today: TODAY });
    assert.equal(labs.body.patient_id, pid);
    assert.equal(labs.body.is_new, false);
    assert.equal(labs.body.patient.facts.labs.inr, '1.4');
    assert.equal(labs.body.patient.facts.labs.plt, '210');
    assert.equal(labs.body.patient.sources.length, 2);
    // No identifier in the paste → the open patient
    const typed = await h.api('POST /api/ir/file', { text: 'platelets 198', patient_id: pid, today: TODAY });
    assert.equal(typed.body.patient_id, pid);
    assert.equal(typed.body.patient.facts.labs.plt, '198');
    assert.equal((await h.counts(n => n === 'ir_patients')).ir_patients, 2);
  });

  await t.test('a typed plan: weekday resolved server-side, attending kept, new procedure joins the library', async () => {
    fileExtra = paste => ({ slot: 'exam', patient: {}, plan: { status: 'ready', procedure: 'gtube', date: 'Tuesday', sedation: 'Minimal', attending: first(paste, /with (\[NAME_\d+\])/), consented: 'false' } });
    const m = h.mark();
    const r = await h.api('POST /api/ir/file', { text: 'G tube Tuesday with Dr. Okafor, minimal sedation, still needs consent', patient_id: pid, today: TODAY });
    fileExtra = () => ({});
    for (const c of h.since(m)) assert.ok(!/Okafor/.test(c.message), 'a doctor name reached a model');
    const p = r.body.patient;
    assert.equal(p.status, 'ready');
    assert.equal(p.facts.plan.date, '12/29/2026');
    assert.equal(p.sedation, 'Minimal');
    assert.equal(p.attending, 'Okafor');
    assert.deepEqual(await restLeaks(), []);
    const events = await h.db.many(`select status, procedure_key, day_offset, via from ir_plan_events where patient_id = $1 order by id`, [pid]);
    assert.deepEqual(events[events.length - 1], { status: 'ready', procedure_key: 'gtube', day_offset: 3, via: 'paste' });
    const ev = await h.db.one(`select * from ir_plan_events where patient_id = $1 order by id desc limit 1`, [pid]);
    assert.equal(ev.month, '2026-12');
    assert.match(irstore.openAt(ev), /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(ev.created_at, undefined);
  });

  await t.test('procedures: ranked by use, typing filters, a custom one persists with nothing assumed', async () => {
    await h.db.query(`update ir_procedures set use_count = 7 where key = 'port'`);
    let list = (await h.api('GET /api/ir/procedures')).body.procedures;
    assert.equal(list[0].key, 'port');
    assert.equal(list[1].key, 'gtube');                    // used once, by the paste above
    const rest = list.slice(2).map(x => x.short_name);
    assert.deepEqual(rest, [...rest].sort((a, b) => a.localeCompare(b)));
    assert.deepEqual((await h.api('GET /api/ir/procedures?q=pcn')).body.procedures.map(x => x.key).sort(), ['pcn_ex', 'pcn_new']);

    const r = await h.api('PUT /api/ir/patients/' + pid, { procedure_name: 'Thoracic duct embolization', today: TODAY });
    assert.equal(r.status, 200);
    assert.equal(r.body.patient.procedure.custom, true);
    assert.equal(r.body.patient.procedure.bleeding_risk, null);
    list = (await h.api('GET /api/ir/procedures?q=thoracic')).body.procedures;
    assert.equal(list.length, 1);
    assert.equal(list[0].custom, true);
    assert.equal(list[0].use_count, 1);
    assert.deepEqual([list[0].bleeding_risk, list[0].abx, list[0].consent], [null, {}, {}]);
    // Same name again is the same row, and picking it again counts
    const again = await h.api('POST /api/ir/procedures', { name: 'thoracic duct embolization' });
    assert.equal(again.body.created, false);
    // A name carrying an identifier is refused
    assert.equal((await h.api('POST /api/ir/procedures', { name: 'Drain for MRN 48213377' })).status, 400);
    // The resident fills in what the reference lacks; built-ins stay locked
    const edit = await h.api('PUT /api/ir/procedures/' + list[0].key, { bleeding_risk: 'high', abx: { k: 'no', note: 'None routinely.' }, consent: { proc: 'Thoracic duct embolization' } });
    assert.equal(edit.body.procedure.bleeding_risk, 'high');
    assert.equal((await h.api('PUT /api/ir/procedures/gtube', { bleeding_risk: 'low' })).status, 400);
    // Back to the G tube for the rest
    const back = await h.api('PUT /api/ir/patients/' + pid, { procedure_key: 'gtube', sedation: 'Moderate', today: TODAY });
    assert.equal(back.body.patient.procedure.key, 'gtube');
    const g = (await h.api('GET /api/ir/procedures?q=gastrostomy')).body.procedures;
    assert.deepEqual(g.map(x => [x.key, x.use_count]), [['gtube', 2]]);
  });

  await t.test('Overview: bullets redacted out, restored back; feedback and own notes persist as tokens', async () => {
    const m = h.mark();
    const r = await h.api('POST /api/ir/patients/' + pid + '/overview', { today: TODAY });
    assert.equal(r.status, 200);
    const calls = noLeaksToModels(m, 'overview');
    assert.match(calls[0].message, /RULE CHECK/);
    assert.match(calls[0].message, /Hold apixaban for 4 doses \(6 doses if CrCl under 50\) prior to the procedure\./);                 // from ir_reference, not from the model
    const bullets = r.body.patient.overview.bullets;
    assert.equal(bullets.length, 3);
    assert.deepEqual([r.body.patient.overview.stale, r.body.patient.overview.built], [false, true]);
    assert.equal(bullets[1].text, 'Consent not yet obtained for Whitlock, Marian; call the daughter at 555-201-8890.');

    const fb = await h.api('PUT /api/ir/patients/' + pid + '/overview-feedback',
      { hash: bullets[2].hash, rating: 'down', note: 'Dr. Ramaswamy is covering; Marian Whitlock already knows' });
    assert.equal(fb.body.feedback.rating, 'down');
    assert.equal(fb.body.feedback.note, 'Dr. Ramaswamy is covering; Marian Whitlock already knows');
    await h.api('PUT /api/ir/patients/' + pid + '/overview-feedback', { hash: bullets[0].hash, read: true });
    const note = await h.api('POST /api/ir/patients/' + pid + '/notes', { text: 'Call Karen Whitlock 555-201-8890 before 5' });
    assert.equal(note.body.note.text, 'Call Karen Whitlock 555-201-8890 before 5');
    assert.deepEqual(await restLeaks(), []);

    // Reload: everything is where it was left
    const p = (await h.api('GET /api/ir/patients/' + pid)).body.patient;
    assert.equal(p.overview.bullets[2].rating, 'down');
    assert.equal(p.overview.bullets[2].note, 'Dr. Ramaswamy is covering; Marian Whitlock already knows');
    assert.equal(p.overview.bullets[0].read, true);
    assert.deepEqual(p.overview.notes.map(n => n.text), ['Call Karen Whitlock 555-201-8890 before 5']);

    // The next generation is told what was not useful — still with no identifiers
    const m2 = h.mark();
    await h.api('POST /api/ir/patients/' + pid + '/overview', { today: TODAY });
    const again = noLeaksToModels(m2, 'overview with feedback');
    assert.match(again[0].message, /NOT USEFUL[\s\S]*No attending is set\./);
    assert.match(again[0].message, /resident's note: \[NAME_\d+\] is covering/);
    // Same bullet text → same hash → its rating and read mark carry over
    const after = (await h.api('GET /api/ir/patients/' + pid)).body.patient.overview.bullets;
    assert.equal(after[2].rating, 'down');
    assert.equal(after[0].read, true);
  });

  await t.test('six outputs: each built through the redaction, restored, editable; a copy is a stored version', async () => {
    for (const [key] of irstore.OUTPUTS) {
      const m = h.mark();
      const r = await h.api('POST /api/ir/patients/' + pid + '/outputs/' + key, { today: TODAY });
      assert.equal(r.status, 200, key);
      assert.equal(r.body.built, true);
      const calls = noLeaksToModels(m, 'output ' + key);
      assert.match(calls[0].message, /=== FILED DATA AND PLAN ===/);
      assert.match(calls[0].message, /PLAN LINES/);
      assert.match(r.body.draft.text, /^IR note for Marian Whitlock \(MRN 48213377\)\./, key);
      // The attending on file is named in the instruction, never in the model payload
      assert.ok(!/Okafor/.test(calls[0].message));
    }
    assert.deepEqual(await restLeaks(), []);
    // A second click shows the stored draft without another model call
    const m = h.mark();
    const again = await h.api('POST /api/ir/patients/' + pid + '/outputs/consult', { today: TODAY });
    assert.equal(again.body.built, false);
    assert.equal(h.since(m).length, 0);

    const text = again.body.draft.text;
    const c1 = await h.api('POST /api/ir/patients/' + pid + '/outputs/consult/copy', { text });
    assert.deepEqual(c1.body, { version: 1, stored: true });
    assert.deepEqual((await h.api('POST /api/ir/patients/' + pid + '/outputs/consult/copy', { text })).body, { version: 1, stored: false });

    // Edit, then copy: a second version that records how many lines changed
    const edited = text.replace('Plan: G tube.', 'Plan: G tube 12/29/2026 with Dr. Ramaswamy.');
    assert.equal((await h.api('PUT /api/ir/patients/' + pid + '/outputs/consult', { text: edited })).body.edited, true);
    assert.deepEqual((await h.api('POST /api/ir/patients/' + pid + '/outputs/consult/copy', { text: edited })).body, { version: 2, stored: true });
    const versions = await h.db.many(`select * from ir_note_versions where patient_id = $1 order by version`, [pid]);
    assert.deepEqual(versions.map(v => [v.version, v.event, v.lines_changed]), [[1, 'copied', 0], [2, 'copied', 1]]);
    assert.equal(irstore.restore(versions[1].text_redacted, irstore.openMap(versions[1])), edited);
    assert.deepEqual(leaks(versions[1].text_redacted), []);
    assert.deepEqual(await restLeaks(), []);

    // The edit survives a reload and a change of plan; the untouched ones go stale
    const quiet = h.mark();
    await h.api('PUT /api/ir/patients/' + pid, { consented: true, today: TODAY });
    const p = (await h.api('GET /api/ir/patients/' + pid)).body.patient;
    assert.equal(p.drafts.consult.text, edited);
    assert.equal(p.drafts.consult.edited, true);
    assert.equal(p.drafts.progress.stale, true);
    // ...and that is all that happens: out of date, not rebuilt. Viewing a
    // stale output returns it as it is; only an explicit rebuild calls a model.
    assert.deepEqual([p.overview.stale, p.overview.built], [true, true]);
    const stale = await h.api('POST /api/ir/patients/' + pid + '/outputs/progress', { today: TODAY });
    assert.deepEqual([stale.body.built, stale.body.draft.stale], [false, true]);
    assert.equal(h.since(quiet).length, 0);
    assert.equal(h.calls.redact.length, quiet.r);
    const fresh = await h.api('POST /api/ir/patients/' + pid + '/outputs/progress', { today: TODAY, rebuild: true });
    assert.deepEqual([fresh.body.built, fresh.body.draft.stale], [true, false]);
    assert.equal(h.since(quiet).length, 1);
    const kept = await h.api('POST /api/ir/patients/' + pid + '/outputs/consult', { today: TODAY });
    assert.equal(kept.body.built, false);
    assert.equal(kept.body.draft.text, edited);
    const rebuilt = await h.api('POST /api/ir/patients/' + pid + '/outputs/consult', { today: TODAY, rebuild: true });
    assert.equal(rebuilt.body.built, true);
    assert.equal(rebuilt.body.draft.edited, false);
    await h.api('PUT /api/ir/patients/' + pid, { consented: false, today: TODAY });
  });

  await t.test('chat: one thread per patient; dates leave as day offsets and come back as dates', async () => {
    const m = h.mark();
    const question = 'Is Marian Whitlock (MRN 48213377) ready? Dr. Ramaswamy asked on 12/24/2026, call 555-201-8890.';
    const r = await h.api('POST /api/ir/chat', { patient_id: pid, message: question, today: TODAY });
    assert.equal(r.status, 200);
    const calls = noLeaksToModels(m, 'chat');
    const sent = calls[0].message;
    assert.match(sent, /TODAY is D\+0 \(Saturday\)/);
    assert.match(sent, /=== SCHEDULE[^\n]*\n- D\+3 \(Tue\): \[NAME_\d+\], Percutaneous gastrostomy tube placement with image guidance, Moderate sedation, \[NAME_\d+\], consent not yet obtained/);
    assert.match(sent, /\[DATE_\d+\] is D-2 \(Thu\)/);                        // the INR date, as an offset
    assert.match(sent, /=== WORKUP LIST[\s\S]*\[Indeterminate\]/);                 // the other patient is in the list
    assert.match(sent, /=== RECENTLY ENTERED/);
    assert.match(calls[0].system, /GUIDELINE REFERENCE/);
    assert.equal(r.body.text, 'Whitlock, Marian is scheduled for Tue 12/29/2026. Consent is still needed.');

    const thread = (await h.api('GET /api/ir/chat?patient_id=' + pid)).body.messages;
    assert.deepEqual(thread.map(x => [x.role, x.content]), [['user', question], ['assistant', 'Whitlock, Marian is scheduled for Tue 12/29/2026. Consent is still needed.']]);
    const storedAnswer = await h.db.one(`select content_redacted from ir_chat_messages where patient_id = $1 and role = 'assistant'`, [pid]);
    assert.match(storedAnswer.content_redacted, /^\[NAME_\d+\] is scheduled for Tue \[DATE_\d+\]\./);   // a date token, not an offset that goes stale
    assert.deepEqual(await restLeaks(), []);
    // The dropdown labels each patient by name and MRN, decrypted for the screen.
    // Neither is in the request body the chat sends the model (system or
    // message) nor in anything it logs.
    const shownRows = (await h.api('GET /api/ir/patients')).body.patients;
    assert.deepEqual(shownRows.map(x => [x.name, x.last, x.mrn]).sort(), [['Delacroix, Jean', 'Delacroix', '70551234'], ['Whitlock, Marian', 'Whitlock', '48213377']]);
    const logged = [], real = { log: console.log, warn: console.warn, error: console.error };
    for (const k of Object.keys(real)) console[k] = (...a) => { logged.push(a.map(String).join(' ')); };
    let asked;
    const ml = h.mark();
    try {
      asked = await h.api('POST /api/ir/chat', { patient_id: pid, message: 'Anything outstanding for this patient and the rest of the list?', today: TODAY });
    } finally { Object.assign(console, real); }
    assert.equal(asked.status, 200);
    const bodies = h.since(ml).map(c => c.system + '\n' + c.message).join('\n');
    assert.match(bodies, /=== WORKUP LIST/);
    for (const row of shownRows) {
      const [last, first] = row.name.split(', ');
      for (const id of [row.name, last, first, row.mrn]) {
        assert.ok(!bodies.includes(id), `the chat request to the model contains "${id}"`);
        assert.ok(!logged.join('\n').includes(id), `a log line contains "${id}"`);
      }
    }
    assert.ok(logged.some(l => l.startsWith('[ir] chat: ')));
    // The other patient's thread is its own
    const other = (await h.api('GET /api/ir/patients')).body.patients.find(x => x.id !== pid);
    assert.deepEqual((await h.api('GET /api/ir/chat?patient_id=' + other.id)).body.messages, []);
    // A follow-up carries the earlier turns, still redacted
    const m2 = h.mark();
    await h.api('POST /api/ir/chat', { patient_id: pid, message: 'And the other one?', today: TODAY });
    assert.match(noLeaksToModels(m2, 'chat follow-up')[0].message, /CONVERSATION SO FAR[\s\S]*RESIDENT: Is \[NAME_\d+\] \(MRN \[MRN_\d+\]\) ready\?/);
    // The dropdown order: most recently opened first, name and status on each row
    await h.api('GET /api/ir/patients/' + other.id + '?open=1');
    const rows = (await h.api('GET /api/ir/patients')).body.patients.sort((a, b) => b.opened - a.opened);
    assert.equal(rows[0].id, other.id);
    assert.deepEqual([rows[1].name, rows[1].status], ['Whitlock, Marian', 'ready']);
  });

  await t.test('list: one row per patient, and the brief summary follows the filed data and the status', async () => {
    const rows = () => h.api('GET /api/ir/patients').then(r => r.body.patients);
    let list = await rows();
    const mine = list.find(x => x.id === pid), other = list.find(x => x.id !== pid);
    // The Brief summary built earlier went stale when the plan changed, so the rule line stands in
    assert.match(mine.blurb, /^Whitlock, Marian 48213377 — 78 yo F w\/ left MCA stroke and dysphagia\. plt 198, INR 1\.4 \(12\/24\/2026\)\. On apixaban\. Plan: G tube 12\/29\/2026, moderate sedation, NPO at MN, needs INR\/CBC, hold apixaban 4 doses/);
    assert.match(mine.blurb, /Needs consent \(daughter Karen Whitlock 555-201-8890\)\.$/);
    assert.deepEqual([mine.status, mine.procedure, mine.flags, mine.needed], ['ready', 'G tube', 0, 2]);
    // A patient filed with no plan starts Indeterminate (white): not sure yet what IR is doing
    assert.equal(other.status, 'indeterminate');
    assert.equal(other.blurb, 'Delacroix, Jean 70551234 — 61 yo. Plan: plan not decided yet.');

    // Status changes show up at once, with no model call
    const m = h.mark();
    await h.api('PUT /api/ir/patients/' + other.id, { status: 'deferred', comment: 'febrile, on pressors', via: 'status_button', today: TODAY });
    list = await rows();
    assert.match(list.find(x => x.id === other.id).blurb, /Plan: no procedure for now, febrile, on pressors\. Re-contact for any change in clinical status\.$/);
    await h.api('PUT /api/ir/patients/' + other.id, { status: 'pending', comment: '', today: TODAY });
    assert.match((await rows()).find(x => x.id === other.id).blurb, /Plan: procedure not set, pending suite availability/);
    assert.equal(h.since(m).filter(c => !/redact/.test(c.label || '')).length, 0);

    // Once the Brief summary is rebuilt for the current data, the list shows it
    await h.api('POST /api/ir/patients/' + pid + '/outputs/blurb', { today: TODAY, rebuild: true });
    assert.match((await rows()).find(x => x.id === pid).blurb, /^IR note for Marian Whitlock \(MRN 48213377\)\./);
    const events = await h.db.many(`select status, via from ir_plan_events where patient_id = $1 order by id`, [other.id]);
    assert.deepEqual(events.map(e => e.status + '/' + e.via), ['indeterminate/paste', 'deferred/status_button', 'pending/by_hand']);
  });

  await t.test('redaction model pass down: nothing goes to Claude, and what is stored is sealed whole', async () => {
    h.model.redactFails = true;
    try {
      const m = h.mark();
      const r = await h.api('POST /api/ir/file', { text: 'Patient: Nguyen, Bao MRN: 31317777\n61 yo with left MCA stroke. IR consult for G tube.', today: TODAY });
      assert.equal(r.status, 200);
      const chat = await h.api('POST /api/ir/chat', { patient_id: r.body.patient_id, message: 'Is Bao Nguyen ready?', today: TODAY });
      assert.equal(chat.status, 200);
      const calls = h.since(m);
      assert.ok(calls.length >= 2);
      assert.ok(calls.every(c => c.provider === 'gemini'), 'unverified text went to Claude');
      // Shown as typed, stored as one opaque token
      assert.equal((await h.api('GET /api/ir/chat?patient_id=' + r.body.patient_id)).body.messages[0].content, 'Is Bao Nguyen ready?');
      const stored = await h.db.many(`select content_redacted from ir_chat_messages where patient_id = $1 order by id`, [r.body.patient_id]);
      assert.match(stored[0].content_redacted, /^\[ID_\d+\]$/);
      const input = await h.db.one(`select text_redacted from ir_inputs where patient_id = $1`, [r.body.patient_id]);
      assert.match(input.text_redacted, /^\[ID_\d+\]$/);
      assert.deepEqual(await restLeaks(), []);
    } finally { h.model.redactFails = false; }
  });

  await t.test('case log: ticking complete + scrubbed in adds the case; reflections are stored as tokens', async () => {
    const a = await h.api('PUT /api/ir/patients/' + pid, { complete: true, today: TODAY });
    assert.equal(a.body.message, undefined);
    const b = await h.api('PUT /api/ir/patients/' + pid, { scrubbed_in: true, today: TODAY });
    assert.equal(b.body.message, 'Added to Case log');
    let cases = (await h.api('GET /api/ir/cases')).body.cases;
    assert.equal(cases.length, 1);
    assert.deepEqual([cases[0].case_date, cases[0].procedure_name, cases[0].attending, cases[0].role, cases[0].source],
      ['12/29/2026', 'Percutaneous gastrostomy tube placement with image guidance', 'Okafor', 'First assistant', 'from_patient']);
    // In the row: the month in the clear, the date only inside the encrypted blob
    const stored = await h.db.one(`select * from ir_case_log where id = $1`, [cases[0].id]);
    assert.equal(stored.case_month, '2026-12');
    assert.deepEqual([stored.case_date, stored.created_at], [undefined, undefined]);
    assert.equal(irstore.openExtra(stored).date, '12/29/2026');
    // Unticking with nothing written removes it; with a reflection it stays
    assert.equal((await h.api('PUT /api/ir/patients/' + pid, { scrubbed_in: false, today: TODAY })).body.message, 'Removed from Case log');
    await h.api('PUT /api/ir/patients/' + pid, { scrubbed_in: true, today: TODAY });
    cases = (await h.api('GET /api/ir/cases')).body.cases;
    const went = 'Marian Whitlock tolerated it; Dr. Ramaswamy let me place the T-fasteners.';
    await h.api('PUT /api/ir/cases/' + cases[0].id, { role: 'Primary operator', site: 'Main campus', went, learned: 'Insufflate more.' });
    assert.equal((await h.api('PUT /api/ir/patients/' + pid, { scrubbed_in: false, today: TODAY })).body.message, 'Kept in Case log because it has notes');
    const saved = (await h.api('GET /api/ir/cases')).body;
    assert.deepEqual([saved.cases[0].role, saved.cases[0].site, saved.cases[0].went, saved.cases[0].learned], ['Primary operator', 'Main campus', went, 'Insufflate more.']);
    assert.equal(saved.cases[0].case_date, '12/29/2026');                                   // saving reflections keeps the encrypted date
    assert.deepEqual(await restLeaks(), []);

    // By hand; a new procedure typed here joins the library too
    const hand = await h.api('POST /api/ir/cases', { date: '12/20/2026', procedure: 'Renal biopsy', attending: 'Dr. Lindqvist', role: 'Observer', site: 'Main campus', today: TODAY });
    assert.equal(hand.body.procedure_created, true);
    assert.equal(hand.body.case.attending, 'Lindqvist');
    const table = (await h.api('GET /api/ir/cases')).body.table.split('\n');
    assert.equal(table[0].split('\t').length, 9);
    assert.equal(table.length, 3);
    assert.match(table[1], /^12\/29\/2026\tPercutaneous gastrostomy/);                       // newest first, by the decrypted date
    assert.match(table[2], /^12\/20\/2026\tRenal biopsy\t/);
    assert.equal((await h.db.one(`select case_month from ir_case_log where patient_id is null`)).case_month, '2026-12');
    assert.equal((await h.api('GET /api/ir/procedures?q=renal')).body.procedures[0].use_count, 1);

    // Removing a patient's case unticks "I scrubbed in", so it does not come straight back
    await h.api('PUT /api/ir/patients/' + pid, { scrubbed_in: true, today: TODAY });
    const mine = (await h.api('GET /api/ir/cases')).body.cases.find(c => c.patient_id === pid);
    assert.equal((await h.api('DELETE /api/ir/cases/' + mine.id)).body.deleted, true);
    const p = (await h.api('GET /api/ir/patients/' + pid)).body.patient;
    assert.deepEqual([p.complete, p.scrubbed_in], [true, false]);
    assert.equal((await h.api('GET /api/ir/cases')).body.cases.length, 1);
    // Back in, with its reflections, for the tests that follow
    assert.equal((await h.api('PUT /api/ir/patients/' + pid, { scrubbed_in: true, today: TODAY })).body.message, 'Added to Case log');
    const back = (await h.api('GET /api/ir/cases')).body.cases.find(c => c.patient_id === pid);
    await h.api('PUT /api/ir/cases/' + back.id, { went, learned: 'Insufflate more.' });
    assert.deepEqual(await restLeaks(), []);
  });

  await t.test('template save bumps the version and keeps the one it replaced', async () => {
    const before = (await h.api('GET /api/ir/templates')).body.templates.find(x => x.key === 'message');
    assert.equal(before.version, 1);
    const r = await h.api('PUT /api/ir/templates/message', { ...before, style_rules: before.style_rules + '\n- Sign off with "IR".' });
    assert.equal(r.status, 200);
    assert.equal(r.body.template.version, 2);
    const kept = await h.db.many(`select version, style_rules from ir_template_versions where key = 'message'`);
    assert.deepEqual(kept, [{ version: 1, style_rules: before.style_rules }]);
  });

  await t.test('workbook: read-only sheets, record numbers instead of names, text as stored', async () => {
    const r = await h.api('GET /api/ir/workbook');
    assert.equal(r.status, 200);
    const w = r.body;
    assert.deepEqual(leaks(JSON.stringify(w)), []);
    assert.deepEqual(fullDates(JSON.stringify({ raw: w.raw.map(x => x.text_redacted), notes: w.notes.map(x => x.text_redacted) })), []);   // stored text: dates are tokens
    assert.deepEqual(w.patients.map(p => p.record_no), ['IR-0001', 'IR-0002', 'IR-0003']);
    assert.ok(w.raw.length >= 4 && w.raw.every(x => /^IR-\d{4}$/.test(x.record_no)));
    assert.ok(w.plans.length >= 3);
    assert.equal(w.notes.length, 2);
    assert.equal(w.feedback.length, 2);
    assert.ok(w.procedures.length >= 10);
    assert.equal(w.templates.find(x => x.key === 'message').history.length, 1);
    assert.ok(w.reference.bleeding && w.reference.antibiotics && w.reference.fasting);
    assert.deepEqual(w.counts, { raw: w.raw.length, notes: 2, feedback: 2 });
  });

  await t.test('a key that cannot read a row shows tokens — nothing throws, nothing blanks', async () => {
    const key = process.env.IR_KEY;
    irstore.setKey(require('crypto').randomBytes(32).toString('base64'));
    try {
      const r = await h.api('GET /api/ir/patients/' + pid);
      assert.equal(r.status, 200);
      assert.equal(r.body.patient.name.display, 'IR-0001');
      assert.match(r.body.patient.drafts.consult.text, /^IR note for \[NAME_\d+\] \(MRN \[MRN_\d+\]\)\./);
      const chat = await h.api('GET /api/ir/chat?patient_id=' + pid);
      assert.equal(chat.status, 200);
      assert.match(chat.body.messages[0].content, /^Is \[NAME_\d+\] \(MRN \[MRN_\d+\]\) ready\?/);
      assert.equal((await h.api('GET /api/ir/patients')).status, 200);
      // Dates need the key too: without it the case log and its table show the month
      const cases = await h.api('GET /api/ir/cases');
      assert.equal(cases.status, 200);
      assert.deepEqual(cases.body.cases.map(c => c.case_date), ['12/2026', '12/2026']);
      assert.deepEqual(fullDates(cases.body.table), []);
      const book = (await h.api('GET /api/ir/workbook')).body;
      assert.deepEqual([...book.raw, ...book.plans, ...book.notes, ...book.feedback].filter(x => x.at !== null), []);
      assert.deepEqual(book.patients.map(x => [x.consulted, x.consult_month]), [['', '2026-12'], ['', '2026-12'], ['', '2026-12']]);
    } finally { irstore.setKey(key); }
    const book = (await h.api('GET /api/ir/workbook')).body;
    assert.match(book.raw[0].at, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(book.patients[0].consulted, '12/26/2026');
    // No encrypted column leaves in a Workbook row
    assert.ok(!/_ct"|_iv"|_tag"/.test(JSON.stringify(book)));
    assert.equal((await h.api('GET /api/ir/patients/' + pid)).body.patient.name.display, 'Whitlock, Marian');
  });

  await t.test('separation, IR → DR: no DR table changed, and the Assist conversation is untouched', async () => {
    assert.deepEqual(await h.counts(n => !n.startsWith('ir_') && n !== 'api_calls'), drBefore);
    const assist = await h.api('GET /api/assist/messages');
    assert.equal(assist.status, 200);
    assert.deepEqual(leaks(JSON.stringify(assist.body)), []);
    assert.equal((await h.db.one(`select count(*)::int as n from assist_messages`)).n, 0);
  });

  await t.test('De-identify this patient: identifiers and every map are gone; the rows stay as tokens', async () => {
    assert.equal((await h.api('POST /api/ir/patients/' + pid + '/deidentify', {})).status, 400);       // needs the record number
    assert.equal((await h.api('GET /api/ir/patients/' + pid)).body.patient.deidentified, false);
    const r = await h.api('POST /api/ir/patients/' + pid + '/deidentify', { confirm: 'IR-0001' });
    assert.equal(r.status, 200);
    assert.equal(r.body.deidentified, true);
    assert.ok(r.body.rows_cleared > 5);

    const row = await h.db.one(`select * from ir_patients where id = $1`, [pid]);
    assert.deepEqual([row.ident_ct, row.ident_iv, row.ident_tag, row.map_ct, row.mrn_hash, row.name_hash, row.scrubbed], [null, null, null, null, null, null, true]);
    for (const table of ['ir_inputs', 'ir_note_drafts', 'ir_note_versions', 'ir_overview_notes', 'ir_overview_feedback', 'ir_chat_messages', 'ir_case_log']) {
      const left = await h.db.one(`select count(*)::int as n, count(map_ct)::int as maps from ${table} where patient_id = $1`, [pid]);
      assert.ok(left.n > 0, table + ' rows kept');
      assert.equal(left.maps, 0, table + ' maps cleared');
    }
    // Dates went with the key: the consult date, the case date and every row time. The months stay.
    assert.deepEqual(await restLeaks(), []);
    assert.equal((await h.db.one(`select count(at_ct)::int as n from ir_plan_events where patient_id = $1`, [pid])).n, 0);
    const myCase = (await h.api('GET /api/ir/cases')).body.cases.find(c => c.patient_id === pid);
    assert.deepEqual([myCase.case_date, myCase.date_known, myCase.case_month], ['12/2026', false, '2026-12']);
    const sheets = (await h.api('GET /api/ir/workbook')).body;
    assert.deepEqual(sheets.patients.find(x => x.record_no === 'IR-0001').consulted, '');
    assert.ok(sheets.raw.filter(x => x.record_no === 'IR-0001').every(x => x.at === null && x.month === '2026-12'));
    assert.ok(sheets.plans.filter(x => x.record_no === 'IR-0001').every(x => x.at === null));
    // Still renders, as tokens; and can no longer be changed or asked about
    const p = (await h.api('GET /api/ir/patients/' + pid)).body.patient;
    assert.equal(p.deidentified, true);
    assert.equal(p.name.display, 'IR-0001');
    assert.equal(p.mrn, '');
    assert.match(p.overview.notes[0].text, /^Call \[NAME_\d+\] \[PHONE_\d+\] before 5$/);
    assert.deepEqual(leaks(JSON.stringify(p)), []);
    assert.equal((await h.api('PUT /api/ir/patients/' + pid, { status: 'deferred' })).status, 400);
    const m = h.mark();
    assert.equal((await h.api('POST /api/ir/chat', { patient_id: pid, message: 'ready?', today: TODAY })).status, 400);
    assert.equal(h.since(m).length, 0);
    // The same MRN pasted again starts a new record rather than re-identifying this one
    const again = await h.api('POST /api/ir/file', { text: PASTE_HP, today: TODAY });
    assert.equal(again.body.is_new, true);
    assert.notEqual(again.body.patient_id, pid);
    // The other patients are untouched
    const others = (await h.api('GET /api/ir/patients')).body.patients;
    assert.ok(others.some(x => x.name === 'Delacroix, Jean'));
  });

  await t.test('indeterminate: the default for a new patient, and it round-trips through filing, List and Workbook', async () => {
    assert.deepEqual((await h.api('GET /api/ir/bootstrap')).body.statuses.map(x => x[0]), ['ready', 'pending', 'indeterminate', 'deferred', 'signed_off']);
    h.model.names.push('Okonkwo, Adaeze', 'Abara, Nkem', 'Brandt, Ilse', 'Castell, Ruy', 'Dvorak, Mila', 'Eze, Chidi');
    IDS.push('Okonkwo', 'Adaeze', '61230987', 'Abara', 'Brandt', 'Castell', 'Dvorak', 'Chidi', '3001122');
    const m = h.mark();
    const r = await h.api('POST /api/ir/file', { text: 'Patient: Okonkwo, Adaeze  MRN: 61230987\n54 yo, IR asked to weigh in on a liver lesion.', today: TODAY });
    assert.equal(r.body.is_new, true);
    assert.equal(r.body.patient.status, 'indeterminate');
    noLeaksToModels(m, 'file');
    const id = r.body.patient_id;
    assert.equal((await h.db.one(`select status from ir_patients where id = $1`, [id])).status, 'indeterminate');
    assert.equal((await h.db.one(`select status from ir_plan_events where patient_id = $1`, [id])).status, 'indeterminate');
    // A paste whose plan says so sets it back from another status; the buttons do too
    await h.api('PUT /api/ir/patients/' + id, { status: 'ready', via: 'status_button', today: TODAY });
    fileExtra = () => ({ slot: 'exam', patient: {}, plan: { status: 'indeterminate', procedure: 'gtube' } });
    const again = await h.api('POST /api/ir/file', { text: 'Not sure yet whether this is a G tube or nothing, will discuss.', patient_id: id, today: TODAY });
    fileExtra = () => ({});
    assert.equal(again.body.patient.status, 'indeterminate');
    assert.ok(again.body.filed.changes.includes('Status: Indeterminate'));
    // List: the status, and a rule line that names what is being considered
    const row = (await h.api('GET /api/ir/patients')).body.patients.find(x => x.id === id);
    assert.deepEqual([row.status, row.procedure], ['indeterminate', 'G tube']);
    assert.match(row.blurb, /Plan: plan not decided yet \(G tube under consideration\)\.$/);
    // Notes say it plainly and plan nothing
    const built = await h.api('POST /api/ir/patients/' + id + '/outputs/progress', { today: TODAY, rebuild: true });
    assert.equal(built.status, 200);
    assert.match(h.calls.claude[h.calls.claude.length - 1].message, /IR plan not yet determined; percutaneous gastrostomy tube placement with image guidance is under consideration\./);
    // Workbook: on the Patients sheet and in the plan history
    const w = (await h.api('GET /api/ir/workbook')).body;
    assert.equal(w.patients.find(x => x.id === id).status, 'indeterminate');
    assert.ok(w.plans.some(x => x.record_no === row.record_no && x.status === 'indeterminate' && x.via === 'paste'));
    // The database refuses anything outside the five
    await assert.rejects(h.db.query(`update ir_patients set status = 'maybe' where id = $1`, [id]));
    assert.equal((await h.api('PUT /api/ir/patients/' + id, { status: 'maybe', today: TODAY })).status, 400);
    assert.deepEqual(await restLeaks(), []);
  });

  await t.test('shifts: the newest shift is the current list; carry-over moves only the ticked patients; two shifts can share a date', async () => {
    const ids = async () => (await h.api('GET /api/ir/patients')).body.patients.map(x => x.name).sort();
    const shifts = () => h.db.many(`select id, to_char(shift_date, 'YYYY-MM-DD') as shift_date, shift_type, carried_from_shift_id, started_at from ir_shifts order by started_at, id`);
    // The shift's date and Day/Night come from the clock in New York, never from the request
    const ny = () => {
      const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
        .formatToParts(new Date()).map(x => [x.type, x.value]));
      return { date: `${parts.year}-${parts.month}-${parts.day}`, type: Number(parts.hour) >= 6 && Number(parts.hour) < 18 ? 'Day' : 'Night' };
    };
    const everyone = await ids();
    assert.equal(everyone.length, 5);
    // Before the first shift: no shift, and every patient shows
    const names = offer => ({ groups: offer.groups.map(g => [g.status, g.checked, g.patients.map(x => x.last).join('; ')]), earlier: offer.earlier.map(x => x.last) });
    const deid = (await h.db.many(`select id from ir_patients where scrubbed`)).map(x => x.id);
    assert.deepEqual(deid, [pid]);
    const allIds = (await h.db.many(`select id from ir_patients`)).map(x => x.id);
    assert.equal(allIds.length, 5);                                                         // four with identifiers + the de-identified one
    // The first press of Start New Shift: with no shift yet, the patients there
    // are ARE the previous list — same defaults, nobody under "earlier", and the
    // de-identified patient is not offered.
    const offer0 = (await h.api('GET /api/ir/shifts/current')).body;
    assert.equal(offer0.shift, null);
    assert.deepEqual(offer0.earlier, []);
    const order = ['ready', 'pending', 'indeterminate', 'deferred', 'signed_off'];
    assert.deepEqual(offer0.groups.map(g => g.status), order.filter(k => offer0.groups.some(g => g.status === k)));
    const offered0 = offer0.groups.flatMap(g => g.patients);
    assert.deepEqual(offered0.map(x => x.last).sort(), ['', 'Delacroix', 'Okonkwo', 'Whitlock']);        // one was filed by MRN alone
    assert.ok(!offered0.some(x => x.id === pid));
    assert.ok(offered0.every(x => x.checked === ['ready', 'pending', 'indeterminate'].includes(x.status) && /^IR-\d{4}$/.test(x.record_no) && x.mrn && x.procedure && x.status_label));
    assert.ok(!/\d{4}-\d{2}-\d{2}/.test(JSON.stringify({ g: offer0.groups, e: offer0.earlier })));   // no dates in the offer
    assert.equal((await h.api('POST /api/ir/shifts', { carry_patient_ids: ['nope'] })).status, 400);

    // Start the first shift with one of them ticked (plus the de-identified id,
    // which never moves). A date or type sent by the client is ignored.
    const kept = offered0.find(x => x.last === 'Okonkwo').id;
    const before = ny();
    const first = await h.api('POST /api/ir/shifts', { shift_date: '2001-01-01', shift_type: 'Night', carry_patient_ids: [kept, pid] });
    const after = ny();
    assert.equal(first.status, 200);
    assert.deepEqual([first.body.carried, first.body.patients.map(x => x.name), first.body.shift.carried_from_shift_id], [1, ['Okonkwo, Adaeze'], null]);
    assert.equal((await h.db.one(`select shift_id from ir_patients where id = $1`, [pid])).shift_id, null);
    const firstCarry = await h.db.one(`select via, from_shift_id from ir_plan_events where patient_id = $1 order by id desc limit 1`, [kept]);
    assert.deepEqual([firstCarry.via, firstCarry.from_shift_id], ['carry_over', null]);      // carried from before any shift
    // The four left behind are now "earlier patients": recent, so offered, unticked
    const offer1 = (await h.api('GET /api/ir/shifts/current')).body;
    assert.deepEqual([offer1.groups.map(g => g.patients.length), offer1.earlier.length, offer1.earlier.every(x => x.checked === false)], [[1], 3, true]);
    assert.ok(!offer1.earlier.some(x => x.id === pid));
    // Start over empty for the rest of this test: Okonkwo goes back to being an earlier patient
    await h.db.query(`update ir_patients set shift_id = null`);
    await h.db.query(`update ir_shifts set started_at = started_at - interval '1 hour'`);
    assert.deepEqual([(await ids()).length, first.body.patients.length], [0, 1]);
    assert.ok([before.date, after.date].includes(first.body.shift.shift_date));
    assert.ok([before.type, after.type].includes(first.body.shift.shift_type));
    assert.deepEqual(Object.keys(first.body.shift).sort(), ['carried_from_shift_id', 'id', 'shift_date', 'shift_type']);
    // There is no "All patients" view (?all=1 is ignored); they stay in the Workbook, off the shift
    const listed = (await h.api('GET /api/ir/patients?all=1')).body;
    assert.deepEqual([listed.patients.length, listed.shift.id], [0, first.body.shift.id]);
    const bookRows = (await h.api('GET /api/ir/workbook')).body.patients;
    assert.deepEqual([bookRows.length, bookRows.filter(x => x.shift_date).length], [5, 0]);
    assert.equal((await h.db.one(`select count(*)::int as n from ir_patients`)).n, 5);

    // Filing puts a patient on the running shift: a new one, and a known one from before it
    const a = await h.api('POST /api/ir/file', { text: 'Patient: Abara, Nkem  MRN: 30011223\n66 yo, IR consult.', today: TODAY });
    const b = await h.api('POST /api/ir/file', { text: 'Patient: Brandt, Ilse  MRN: 30011224\n59 yo, IR consult.', today: TODAY });
    const c = await h.api('POST /api/ir/file', { text: 'Patient: Castell, Ruy  MRN: 30011225\n71 yo, IR consult.', today: TODAY });
    const d = await h.api('POST /api/ir/file', { text: 'Patient: Dvorak, Mila  MRN: 30011226\n48 yo, IR consult.', today: TODAY });
    const e = await h.api('POST /api/ir/file', { text: 'Patient: Eze, Chidi  MRN: 30011227\n80 yo, IR consult.', today: TODAY });
    const old = await h.api('POST /api/ir/file', { text: 'Patient: Delacroix, Jean  MRN: 70551234\nAfebrile overnight.', today: TODAY });
    assert.equal(old.body.is_new, false);
    assert.ok(old.body.filed.changes.includes('Added to the current shift'));
    const [A, B, C, D, E, O] = [a, b, c, d, e, old].map(x => x.body.patient_id);
    await h.api('PUT /api/ir/patients/' + A, { status: 'ready', via: 'status_button', today: TODAY });
    await h.api('PUT /api/ir/patients/' + B, { status: 'pending', via: 'status_button', today: TODAY });
    await h.api('PUT /api/ir/patients/' + D, { status: 'deferred', via: 'status_button', today: TODAY });
    await h.api('PUT /api/ir/patients/' + E, { status: 'signed_off', via: 'status_button', today: TODAY });
    await h.api('PUT /api/ir/patients/' + O, { status: 'deferred', via: 'status_button', today: TODAY });
    assert.deepEqual(await ids(), ['Abara, Nkem', 'Brandt, Ilse', 'Castell, Ruy', 'Delacroix, Jean', 'Dvorak, Mila', 'Eze, Chidi']);
    // Nothing a patient screen receives names the shift's date
    assert.equal((await h.api('GET /api/ir/patients/' + A)).body.patient.carried_from, undefined);

    // "The previous list" is the current shift, whatever its date. Pretend it was
    // started a day earlier, so the Overview's day offset below has something to say.
    await h.db.query(`update ir_shifts set shift_date = '2026-12-26', started_at = started_at - interval '1 day' where id = $1`, [first.body.shift.id]);
    const cur = (await h.api('GET /api/ir/shifts/current')).body.shift;
    assert.deepEqual([cur.id, cur.shift_date], [first.body.shift.id, '2026-12-26']);
    // Its patients, grouped green, yellow, white, red, gray. Green, yellow and
    // white come ticked; red and gray are listed unticked.
    const offer = (await h.api('GET /api/ir/shifts/current')).body;
    assert.deepEqual(names(offer).groups, [
      ['ready', true, 'Abara'], ['pending', true, 'Brandt'], ['indeterminate', true, 'Castell'],
      ['deferred', false, 'Delacroix; Dvorak'], ['signed_off', false, 'Eze']]);
    assert.ok(offer.groups.every(g => g.patients.every(x => x.checked === g.checked && /^IR-\d{4}$/.test(x.record_no) && x.procedure)));
    // Under it, the earlier patients: not on the current shift, not
    // de-identified, opened in the past 14 days. All unticked, no dates.
    const stranger = (await h.db.one(`select patient_id from ir_inputs where month = '2026-12' and patient_id not in (select id from ir_patients where shift_id is not null) order by id desc limit 1`)).patient_id;
    assert.equal((await h.api('GET /api/ir/patients/' + stranger)).body.patient.name.display, 'Okonkwo, Adaeze');
    assert.deepEqual(offer.earlier.map(x => [x.last, x.checked]).sort(), [['', false], ['Okonkwo', false], ['Whitlock', false]]);
    assert.ok(!offer.earlier.some(x => x.id === pid));                                       // never the de-identified one
    assert.ok(!/\d{4}-\d{2}-\d{2}/.test(JSON.stringify({ g: offer.groups, e: offer.earlier })));
    // One of them was last opened three weeks ago: no longer offered. The time
    // is stored encrypted; the row holds no date.
    const stale = offer.earlier.find(x => x.last === '').id;
    assert.match(irstore.decryptJson(...Object.values(await h.db.one(`select opened_ct, opened_iv, opened_tag from ir_patients where id = $1`, [stranger]))).at, /^\d{4}-\d{2}-\d{2}T/);
    await h.db.query(`update ir_patients set opened_ct = $2, opened_iv = $3, opened_tag = $4 where id = $1`, [stale, ...irstore.sealAt(new Date(Date.now() - 21 * 86400000).toISOString())]);
    assert.deepEqual((await h.api('GET /api/ir/shifts/current')).body.earlier.map(x => x.last).sort(), ['Okonkwo', 'Whitlock']);
    // ...and opening them again brings them back
    await h.api('GET /api/ir/patients/' + stale + '?open=1');
    assert.equal((await h.api('GET /api/ir/shifts/current')).body.earlier.length, 3);
    await h.db.query(`update ir_patients set opened_ct = $2, opened_iv = $3, opened_tag = $4 where id = $1`, [stale, ...irstore.sealAt(new Date(Date.now() - 21 * 86400000).toISOString())]);

    // Continue with the defaults minus one green, plus one red ticked by hand,
    // plus one earlier patient ticked. The de-identified id never moves.
    const evBefore = (await h.db.one(`select coalesce(max(id), 0)::int as m from ir_plan_events`)).m;
    const quiet = h.mark(), redactions = h.calls.redact.length;
    const next = await h.api('POST /api/ir/shifts', { carry_patient_ids: [B, C, D, stranger, pid] });
    assert.deepEqual([h.since(quiet).length, h.calls.redact.length], [0, redactions]);      // starting a shift calls no model
    assert.equal(next.status, 200);
    assert.deepEqual([next.body.carried, next.body.shift.carried_from_shift_id], [4, cur.id]);
    assert.notEqual(next.body.shift.id, cur.id);
    assert.deepEqual(await ids(), ['Brandt, Ilse', 'Castell, Ruy', 'Dvorak, Mila', 'Okonkwo, Adaeze']);
    // Unticked ones stay where they were: on the old shift, or on none (the other earlier patients)
    const where = Object.fromEntries((await h.db.many(`select id, shift_id from ir_patients`)).map(x => [x.id, x.shift_id === null ? null : Number(x.shift_id)]));
    assert.deepEqual([A, B, C, D, E, O, stranger, stale, pid].map(x => where[x]),
      [cur.id, next.body.shift.id, next.body.shift.id, next.body.shift.id, cur.id, cur.id, next.body.shift.id, null, null]);
    // Each carried patient has a plan event pointing at the shift it came from (none for the earlier patient)
    const ev = await h.db.many(`select patient_id, status, via, from_shift_id, month from ir_plan_events where via = 'carry_over' and id > $1 order by id`, [evBefore]);
    assert.deepEqual(ev.map(x => x.patient_id).sort(), [B, C, D, stranger].sort());
    assert.ok(ev.every(x => (x.patient_id === stranger ? x.from_shift_id === null : Number(x.from_shift_id) === cur.id) && x.month === next.body.shift.shift_date.slice(0, 7)));
    await h.db.query(`update ir_patients set shift_id = null where id = $1`, [stranger]);    // back off the list, for the counts below
    assert.equal(ev.find(x => x.patient_id === D).status, 'deferred');
    assert.equal((await h.api('GET /api/ir/patients/' + B)).body.patient.overview.stale, true);

    // The Overview hears about the carry-over as a day offset, never a date
    const mo = h.mark();
    assert.equal((await h.api('POST /api/ir/patients/' + B + '/overview', { today: '2026-12-27' })).status, 200);
    const sent = noLeaksToModels(mo, 'overview after carry-over').find(x => x.system.startsWith('You write the Overview')).message;
    assert.match(sent, /Shift: carried over from the previous shift \(D-1 \(Sat\)\)/);
    assert.deepEqual(fullDates(sent), []);
    // A patient who was not carried over hears nothing about shifts
    const mn = h.mark();
    await h.api('POST /api/ir/patients/' + A + '/overview', { today: '2026-12-27' });
    assert.ok(!/Shift:/.test(h.since(mn).find(x => x.system.startsWith('You write the Overview')).message));

    // The chat's list is the current shift's patients
    const mc = h.mark();
    await h.api('POST /api/ir/chat', { patient_id: B, message: 'Who is on the list?', today: '2026-12-27' });
    const chat = noLeaksToModels(mc, 'chat on a shift').find(x => /=== WORKUP LIST/.test(x.message)).message;
    assert.equal((chat.match(/^- \[(Ready|Pending|Indeterminate|Deferred|Signed off)[^\]]*\] /gm) || []).length, 3);

    // Start new shift twice on one date (day into night): a second list. Both
    // rows exist with the same date, and the newer one is the current shift.
    const third = await h.api('POST /api/ir/shifts', { carry_patient_ids: [B, D] });
    assert.equal(third.status, 200);
    const rows = await shifts();
    assert.equal(rows.length, 3);
    const [, second, last] = rows;
    assert.deepEqual([Number(second.id), Number(last.id)], [next.body.shift.id, third.body.shift.id]);
    assert.notEqual(second.id, last.id);
    assert.equal(second.shift_date, last.shift_date);                                        // two shifts, one date
    assert.ok(new Date(last.started_at) > new Date(second.started_at));
    assert.equal((await h.api('GET /api/ir/shifts/current')).body.shift.id, third.body.shift.id);
    assert.deepEqual([third.body.carried, third.body.shift.carried_from_shift_id], [2, next.body.shift.id]);
    assert.deepEqual(await ids(), ['Brandt, Ilse', 'Dvorak, Mila']);
    // The one left behind stays on the earlier list of the same date
    assert.equal(Number((await h.db.one(`select shift_id from ir_patients where id = $1`, [C])).shift_id), next.body.shift.id);
    // No unique rule on the date is left in the schema
    assert.equal((await h.db.one(`select count(*)::int as n from pg_constraint where conrelid = 'ir_shifts'::regclass and contype = 'u'`)).n, 0);
    // The previous list is the current shift's; the ones left on older shifts are under "earlier", unticked
    const offeredNow = (await h.api('GET /api/ir/shifts/current')).body;
    assert.deepEqual(offeredNow.groups.map(g => [g.status, g.checked, g.patients.length]), [['pending', true, 1], ['deferred', false, 1]]);
    assert.deepEqual(offeredNow.earlier.map(x => x.last).sort(), ['Abara', 'Castell', 'Delacroix', 'Eze', 'Okonkwo', 'Whitlock']);

    // "Start a new list": empty, and the previous list keeps its patients
    const empty = await h.api('POST /api/ir/shifts', { carry_patient_ids: [] });
    assert.deepEqual([empty.body.carried, empty.body.patients.length, empty.body.shift.carried_from_shift_id], [0, 0, null]);
    assert.deepEqual(await ids(), []);
    assert.equal((await h.api('GET /api/ir/workbook')).body.patients.length, 10);           // nothing was deleted
    assert.equal((await h.db.one(`select count(*)::int as n from ir_patients where shift_id = $1`, [third.body.shift.id])).n, 2);
    // Filing a paste that matches one by MRN brings them onto the current list
    const backOn = await h.api('POST /api/ir/file', { text: 'Patient: Brandt, Ilse  MRN: 30011224\nNPO since midnight.', today: TODAY });
    assert.deepEqual([backOn.body.is_new, backOn.body.patient_id], [false, B]);
    assert.deepEqual(await ids(), ['Brandt, Ilse']);

    // De-identify a carried patient: off the shift, and nothing on their rows
    // resolves to a full date — not in a column, not through a shift reference
    const recordNo = (await h.db.one(`select record_no from ir_patients where id = $1`, [B])).record_no;
    const month = empty.body.shift.shift_date.slice(0, 7);
    assert.equal((await h.api('POST /api/ir/patients/' + B + '/deidentify', { confirm: recordNo })).status, 200);
    const gone = await h.db.one(`select shift_id, shift_month, scrubbed from ir_patients where id = $1`, [B]);
    assert.deepEqual([gone.shift_id, gone.shift_month, gone.scrubbed], [null, month, true]);
    const carries = await h.db.many(`select from_shift_id, from_shift_month from ir_plan_events where patient_id = $1 and via = 'carry_over' order by id`, [B]);
    assert.deepEqual(carries.map(x => [x.from_shift_id, x.from_shift_month]), [[null, '2026-12'], [null, month]]);
    // Every column on any ir_* table that points at a shift is null for this patient's rows
    const refs = await h.db.many(
      `select c.conrelid::regclass::text as tbl, a.attname as col from pg_constraint c
         join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any(c.conkey)
        where c.contype = 'f' and c.confrelid = 'ir_shifts'::regclass and c.conrelid <> 'ir_shifts'::regclass`);
    assert.deepEqual(refs.map(x => x.tbl + '.' + x.col).sort(), ['ir_patients.shift_id', 'ir_plan_events.from_shift_id']);
    for (const ref of refs) {
      const key = ref.tbl === 'ir_patients' ? 'id' : 'patient_id';
      assert.equal((await h.db.one(`select count(*)::int as n from ${ref.tbl} where ${key} = $1 and ${ref.col} is not null`, [B])).n, 0, `${ref.tbl}.${ref.col}`);
    }
    // ...and no column of those rows holds a full date itself
    let mine = '';
    for (const table of IR_TABLES) {
      const key = table === 'ir_patients' ? 'id' : 'patient_id';
      mine += (await h.db.many(`select row_to_json(x)::text as j from ${table} x where ${key} = $1`, [B])).map(r => r.j).join('\n');
    }
    assert.ok(mine.length > 200);
    assert.deepEqual([...leaks(mine), ...fullDates(mine)], []);
    // Off every list now (the Workbook still has them, with a month where the shift date was),
    // and offered by Start New Shift in neither group
    assert.deepEqual(await ids(), []);
    const afterDeid = (await h.api('GET /api/ir/shifts/current')).body;
    assert.ok(![...afterDeid.groups.flatMap(g => g.patients), ...afterDeid.earlier].some(x => x.id === B || x.id === pid));
    assert.equal((await h.db.one(`select count(opened_ct)::int as n from ir_patients where scrubbed`)).n, 0);
    const book = (await h.api('GET /api/ir/workbook')).body.patients;
    assert.deepEqual([book.find(x => x.id === B).shift_date, book.find(x => x.id === B).shift_month], ['', month]);
    assert.equal(book.find(x => x.id === A).shift_date, '2026-12-26');                      // the Workbook's plain date column
    // Patient tables still hold no identifier and no full date (shift dates live in ir_shifts only)
    assert.deepEqual(await restLeaks(), []);
  });
});
