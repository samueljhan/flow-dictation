// Add patient, File from a rail card, and Remove patient, against the real
// server and a throwaway database with both model providers stubbed (see
// test-support/harness.js). Starts with no patients and no shift. Skipped
// unless a throwaway Postgres is available.
const test = require('node:test');
const assert = require('node:assert/strict');
const harness = require('../test-support/harness');
const irstore = require('../irstore');

const TODAY = '2026-12-28';
const first = (text, re) => (re.exec(text) || [])[1] || '';

test('IR: Add patient, File from a card, Remove patient', { skip: harness.skip }, async t => {
  const h = await harness.start();
  t.after(() => h.stop());
  irstore.setKey(process.env.IR_KEY);           // irstore was loaded before the harness chose the key
  h.model.names = ['Whitlock, Marian', 'Delacroix, Jean', 'Brandt, Ilse'];
  h.model.answer = rec => {
    if (!rec.system.startsWith('You file pasted chart text')) return 'ok';
    const paste = rec.message.split('=== PASTED TEXT ===\n')[1] || '';
    return JSON.stringify({
      slot: 'hp',
      patient: { name: first(paste, /Patient: (\[NAME_\d+\])/), mrn: first(paste, /MRN:? (\[MRN_\d+\])/) },
      fields: { age: first(paste, /(\d+) yo/), labs: { plt: first(paste, /platelets (\d+)/) } },
      plan: {}
    });
  };

  const IR_TABLES = ['ir_patients', 'ir_inputs', 'ir_plan_events', 'ir_note_drafts', 'ir_note_versions', 'ir_overview_notes',
    'ir_overview_feedback', 'ir_case_log', 'ir_chat_messages', 'ir_shifts'];
  // Every plaintext column of every ir_* patient table: ciphertext, HMAC and id columns are left out
  async function plaintext() {
    let all = '';
    for (const table of IR_TABLES) {
      for (const r of await h.db.many(`select to_jsonb(x) as j from ${table} x`)) {
        all += JSON.stringify(Object.fromEntries(Object.entries(r.j).filter(([k]) => !/(_ct|_iv|_tag|_hash)$/.test(k) && k !== 'id' && k !== 'patient_id'))) + '\n';
      }
    }
    return all;
  }
  const found = (text, ids) => ids.filter(id => String(text).toLowerCase().includes(id.toLowerCase()));
  const rowCounts = () => h.counts(n => n.startsWith('ir_'));
  const list = async () => (await h.api('GET /api/ir/patients')).body.patients;
  const quiet = (m, r) => assert.deepEqual([h.since(m).length, h.calls.redact.length], [0, r], 'a model was called');
  const TYPED = ['Whitlock', 'Marian', '48213377', 'Okelo', 'Zubiri', '7741', 'Delacroix', '70551234', 'Brandt', '30011224'];
  let nothing, named, numbered, pasted;

  await t.test('add with nothing: an empty patient shown by record number, Indeterminate, no model call', async () => {
    const m = h.mark(), r0 = h.calls.redact.length;
    const r = await h.api('POST /api/ir/patients', { name: '', mrn: '', text: '', today: TODAY });
    assert.equal(r.status, 200);
    quiet(m, r0);
    nothing = r.body.patient_id;
    const p = r.body.patient;
    assert.deepEqual([r.body.is_new, r.body.added_to, r.body.filed], [true, undefined, undefined]);
    assert.deepEqual([p.record_no, p.name.display, p.mrn, p.status, p.sources.length], ['IR-0001', 'IR-0001', '', 'indeterminate', 0]);
    assert.deepEqual((await list()).map(x => x.name), ['IR-0001']);
    const row = await h.db.one(`select mrn_hash, name_hash, status from ir_patients where id = $1`, [nothing]);
    assert.deepEqual(row, { mrn_hash: null, name_hash: null, status: 'indeterminate' });
    assert.deepEqual((await h.db.many(`select status, via from ir_plan_events where patient_id = $1`, [nothing])), [{ status: 'indeterminate', via: 'added' }]);
  });

  await t.test('add with only a name: in the encrypted blob and the name hash, nowhere in plaintext', async () => {
    const m = h.mark(), r0 = h.calls.redact.length;
    const r = await h.api('POST /api/ir/patients', { name: 'Whitlock, Marian', today: TODAY });
    quiet(m, r0);
    named = r.body.patient_id;
    assert.deepEqual([r.body.is_new, r.body.patient.name.display, r.body.patient.mrn, r.body.patient.status], [true, 'Whitlock, Marian', '', 'indeterminate']);
    const row = await h.db.one(`select mrn_hash, name_hash, ident_ct, ident_iv, ident_tag from ir_patients where id = $1`, [named]);
    assert.deepEqual([row.mrn_hash, row.name_hash], [null, irstore.nameHash('Whitlock')]);
    assert.deepEqual(irstore.decryptJson(row.ident_ct, row.ident_iv, row.ident_tag).name, { last: 'Whitlock', first: 'Marian' });
    assert.deepEqual(found(await plaintext(), TYPED), []);
    // A name alone never matches: a second "Whitlock" is a second patient
    const twin = await h.api('POST /api/ir/patients', { name: 'Marian Whitlock', today: TODAY });
    assert.equal(twin.body.is_new, true);
    await h.db.query(`delete from ir_plan_events where patient_id = $1`, [twin.body.patient_id]);
    await h.db.query(`delete from ir_patients where id = $1`, [twin.body.patient_id]);
  });

  await t.test('add with only an MRN: in the blob and the MRN hash; a bad MRN is refused', async () => {
    const m = h.mark(), r0 = h.calls.redact.length;
    const r = await h.api('POST /api/ir/patients', { mrn: ' 7055-1234 ', today: TODAY });
    quiet(m, r0);
    numbered = r.body.patient_id;
    assert.deepEqual([r.body.is_new, r.body.patient.mrn, r.body.patient.name.display], [true, '70551234', r.body.patient.record_no]);
    assert.equal((await h.db.one(`select mrn_hash from ir_patients where id = $1`, [numbered])).mrn_hash, irstore.mrnHash('70551234'));
    assert.deepEqual(found(await plaintext(), TYPED), []);
    assert.equal((await h.api('POST /api/ir/patients', { mrn: 'abc', today: TODAY })).status, 400);
    assert.equal((await h.api('POST /api/ir/patients', { name: '[NAME_1]', today: TODAY })).status, 400);
  });

  await t.test('add with only a paste: filed through the redaction, identity read from the paste', async () => {
    const m = h.mark();
    const r = await h.api('POST /api/ir/patients', { text: 'Patient: Brandt, Ilse  MRN: 30011224\n59 yo, IR consult. platelets 210', today: TODAY });
    pasted = r.body.patient_id;
    const calls = h.since(m);
    assert.equal(calls.length, 1);
    assert.deepEqual(found(calls.map(c => c.system + c.message).join('\n'), ['Brandt', '30011224']), []);
    assert.deepEqual([r.body.is_new, r.body.patient.name.display, r.body.patient.mrn, r.body.patient.status, r.body.patient.facts.labs.plt],
      [true, 'Brandt, Ilse', '30011224', 'indeterminate', '210']);
    assert.equal(r.body.filed.who, 'Brandt, Ilse');
    assert.deepEqual(found(await plaintext(), TYPED), []);
    assert.equal((await list()).length, 4);
  });

  await t.test('an existing MRN does not duplicate: typed or in the paste, it opens that patient and says "Added to"', async () => {
    const before = (await rowCounts()).ir_patients;
    // Typed MRN, no paste: nothing filed, no model
    const m = h.mark(), r0 = h.calls.redact.length;
    const a = await h.api('POST /api/ir/patients', { mrn: '70551234', name: 'Delacroix, Jean', today: TODAY });
    quiet(m, r0);
    assert.deepEqual([a.body.is_new, a.body.patient_id, a.body.added_to], [false, numbered, 'Delacroix, Jean']);   // the typed name filled the blank
    // Typed MRN with a paste: filed to them
    const b = await h.api('POST /api/ir/patients', { mrn: '70551234', text: 'platelets 150', today: TODAY });
    assert.deepEqual([b.body.is_new, b.body.patient_id, b.body.added_to, b.body.patient.facts.labs.plt, b.body.patient.sources.length], [false, numbered, 'Delacroix, Jean', '150', 1]);
    // MRN only in the paste, unlabelled
    const c = await h.api('POST /api/ir/patients', { text: 'Brandt 30011224 platelets 99', today: TODAY });
    assert.deepEqual([c.body.is_new, c.body.patient_id, c.body.added_to, c.body.patient.facts.labs.plt], [false, pasted, 'Brandt, Ilse', '99']);
    // A typed name does not replace the one on file
    const d = await h.api('POST /api/ir/patients', { mrn: '30011224', name: 'Somebody Else', today: TODAY });
    assert.deepEqual([d.body.patient_id, d.body.patient.name.display], [pasted, 'Brandt, Ilse']);
    assert.equal((await rowCounts()).ir_patients, before);
  });

  await t.test('typed identifiers are known to the redaction: tokenized in every payload even when both passes miss them', async () => {
    const names = h.model.names;
    h.model.names = [];                                        // the model pass finds nothing
    try {
      const m = h.mark();
      // A 4-digit MRN is below the pattern pass (6 to 10 digits); the names are in three letter cases
      const text = 'okelo zubiri seen today, chart 7741. ZUBIRI is NPO.\nPt Zubiri, Okelo for G tube; Okelo agrees. 67 yo.';
      const r = await h.api('POST /api/ir/patients', { name: 'Zubiri, Okelo', mrn: '7741', text, today: TODAY });
      assert.equal(r.status, 200);
      const sent = [...h.since(m).map(c => c.system + '\n' + c.message), ...h.calls.redact.slice(m.r).map(c => c.text)];
      assert.ok(sent.length >= 2);                             // the redaction model pass and the filing call
      for (const s of sent) assert.deepEqual(found(s, ['zubiri', 'okelo', '7741']), []);
      assert.match(h.since(m)[0].message, /\[NAME_\d+\] seen today, chart \[MRN_\d+\]\. \[NAME_\d+\] is NPO\./);
      assert.equal(h.since(m)[0].provider, 'claude');
      // Typed wins; the screen gets everything back; nothing readable at rest
      const p = r.body.patient;
      assert.deepEqual([p.name.display, p.mrn, p.facts.age], ['Zubiri, Okelo', '7741', '67']);
      const input = await h.db.one(`select text_redacted, map_ct, map_iv, map_tag from ir_inputs where patient_id = $1`, [r.body.patient_id]);
      assert.equal(irstore.restore(input.text_redacted, irstore.openMap(input)), text);
      assert.deepEqual(found(await plaintext(), TYPED), []);
      const row = await h.db.one(`select mrn_hash, name_hash from ir_patients where id = $1`, [r.body.patient_id]);
      assert.deepEqual([row.mrn_hash, row.name_hash], [irstore.mrnHash('7741'), irstore.nameHash('Zubiri')]);
      // A later paste to the same patient: the identifiers on file are known too
      const m2 = h.mark();
      await h.api('POST /api/ir/file', { text: 'zubiri platelets 88, chart 7741', patient_id: r.body.patient_id, today: TODAY });
      for (const s of [...h.since(m2).map(c => c.message), ...h.calls.redact.slice(m2.r).map(c => c.text)]) assert.deepEqual(found(s, ['zubiri', '7741']), []);
      assert.deepEqual(found(await plaintext(), TYPED), []);
    } finally { h.model.names = names; }
  });

  await t.test('typed wins over the paste; a different MRN in the paste is filed anyway with a note on the status card', async () => {
    const r = await h.api('POST /api/ir/patients', { name: 'Castell, Ruy', mrn: '55500011', text: 'Patient: Whitlock, Marian  MRN: 55500099\n71 yo.', today: TODAY });
    const p = r.body.patient;
    assert.deepEqual([r.body.is_new, p.name.display, p.mrn, p.sources.length, p.mrn_discrepancy], [true, 'Castell, Ruy', '55500011', 1, ['55500099']]);
    assert.ok(r.body.filed.changes.includes('The paste carries a different MRN: 55500099'));
    assert.deepEqual(found(await plaintext(), ['55500011', '55500099', 'Castell']), []);
    assert.equal((await h.db.one(`select count(*)::int as n from ir_patients where mrn_hash = $1`, [irstore.mrnHash('55500099')])).n, 0);
    const cleared = await h.api('PUT /api/ir/patients/' + r.body.patient_id, { dismiss_mrn_note: true, today: TODAY });
    assert.deepEqual([cleared.body.patient.mrn_discrepancy, cleared.body.patient.mrn], [[], '55500011']);
  });

  await t.test('File from a card: it goes to that card\'s patient, whoever else was last opened', async () => {
    await h.api('GET /api/ir/patients/' + pasted + '?open=1');             // another patient is the open one
    const r = await h.api('POST /api/ir/file', { text: 'platelets 198', patient_id: named, today: TODAY });
    assert.deepEqual([r.body.patient_id, r.body.is_new, r.body.added_to, r.body.patient.facts.labs.plt, r.body.filed.who], [named, false, undefined, '198', 'Whitlock, Marian']);
    assert.equal((await h.api('GET /api/ir/patients/' + pasted)).body.patient.facts.labs.plt, '99');
    // The card's patient had no MRN: one in the paste that nobody else has becomes theirs
    const own = await h.api('POST /api/ir/file', { text: 'Patient: Whitlock, Marian MRN: 48213377\nplatelets 201', patient_id: named, today: TODAY });
    assert.deepEqual([own.body.patient.mrn, own.body.patient.mrn_discrepancy, own.body.conflict], ['48213377', [], undefined]);
    assert.equal((await h.api('POST /api/ir/file', { text: 'x', patient_id: 'nope', today: TODAY })).status, 404);
    assert.equal((await h.api('POST /api/ir/file', { text: '', patient_id: named, today: TODAY })).status, 400);
  });

  await t.test('the wrong-MRN prompt: a paste with another patient\'s MRN is not filed until the resident chooses', async () => {
    const before = await rowCounts(), m = h.mark(), r0 = h.calls.redact.length;
    const text = 'MRN: 30011224\nplatelets 77';
    const ask = await h.api('POST /api/ir/file', { text, patient_id: named, today: TODAY });
    assert.equal(ask.status, 200);
    assert.deepEqual(ask.body, { conflict: { other: { id: pasted, name: 'Brandt, Ilse' }, target: { id: named, name: 'Whitlock, Marian' } } });
    quiet(m, r0);
    assert.deepEqual(await rowCounts(), before);                            // nothing was filed
    // "File it there": to the other patient
    const there = await h.api('POST /api/ir/file', { text, patient_id: pasted, today: TODAY });
    assert.deepEqual([there.body.patient_id, there.body.patient.facts.labs.plt, there.body.patient.mrn_discrepancy], [pasted, '77', []]);
    // "File to this one anyway": filed here, with the note; the MRN stays the other patient's
    const here = await h.api('POST /api/ir/file', { text, patient_id: named, force: true, today: TODAY });
    assert.deepEqual([here.body.patient_id, here.body.patient.facts.labs.plt, here.body.patient.mrn, here.body.patient.mrn_discrepancy], [named, '77', '48213377', ['30011224']]);
    assert.equal((await h.db.one(`select count(*)::int as n from ir_patients where mrn_hash = $1`, [irstore.mrnHash('30011224')])).n, 1);
    // A paste that carries the card's own MRN as well is not questioned
    const both = await h.api('POST /api/ir/file', { text: 'List: 48213377 platelets 60; 30011224 platelets 61', patient_id: named, today: TODAY });
    assert.equal(both.body.conflict, undefined);
    assert.deepEqual(found(await plaintext(), TYPED), []);
  });

  await t.test('Remove patient: off the list, every row kept, offered under Earlier patients, back when a paste matches the MRN', async () => {
    // In the Case log first, so that can be checked afterwards
    await h.api('PUT /api/ir/patients/' + pasted, { complete: true, scrubbed_in: true, today: TODAY });
    assert.equal((await h.api('GET /api/ir/cases')).body.cases.length, 1);
    const all = (await list()).map(x => x.id);
    assert.equal(all.length, 6);
    assert.equal((await h.api('GET /api/ir/patients')).body.shift, null);
    const before = await rowCounts(), m = h.mark(), r0 = h.calls.redact.length;

    // Before the first shift the list is everyone, so the first removal starts the list without them
    const r = await h.api('POST /api/ir/patients/' + pasted + '/remove', { today: TODAY });
    assert.equal(r.status, 200);
    quiet(m, r0);
    assert.deepEqual([r.body.removed, r.body.patients.length, r.body.patients.some(x => x.id === pasted), !!r.body.shift], [true, 5, false, true]);
    assert.deepEqual((await list()).map(x => x.id).sort(), all.filter(x => x !== pasted).sort());
    const after = await rowCounts();
    assert.deepEqual(after, { ...before, ir_plan_events: before.ir_plan_events + 1, ir_shifts: before.ir_shifts + 1 });   // nothing deleted
    const ev = await h.db.one(`select status, via, from_shift_id, month from ir_plan_events where patient_id = $1 order by id desc limit 1`, [pasted]);
    assert.deepEqual(ev, { status: 'indeterminate', via: 'removed', from_shift_id: null, month: '2026-12' });
    assert.equal((await h.db.one(`select shift_id from ir_patients where id = $1`, [pasted])).shift_id, null);
    // Still in the Workbook and the Case log, and still readable
    const book = (await h.api('GET /api/ir/workbook')).body;
    assert.equal(book.patients.length, 6);
    assert.ok(book.patients.some(x => x.id === pasted) && book.plans.some(x => x.via === 'removed'));
    assert.equal((await h.api('GET /api/ir/cases')).body.cases.length, 1);
    assert.equal((await h.api('GET /api/ir/patients/' + pasted)).body.patient.name.display, 'Brandt, Ilse');
    // Offered by Start New Shift under "Earlier patients", unticked
    const offer = (await h.api('GET /api/ir/shifts/current')).body;
    assert.deepEqual(offer.earlier.map(x => [x.id, x.checked]), [[pasted, false]]);
    assert.ok(!offer.groups.flatMap(g => g.patients).some(x => x.id === pasted));
    // Not on the list, so it cannot be removed twice
    assert.equal((await h.api('POST /api/ir/patients/' + pasted + '/remove', { today: TODAY })).status, 400);

    // With a shift running: the same, and the event remembers the list they came off
    const shiftId = offer.shift.id, b2 = await rowCounts();
    const r2 = await h.api('POST /api/ir/patients/' + nothing + '/remove', { today: TODAY });
    assert.deepEqual([r2.body.patients.length, r2.body.shift.id], [4, shiftId]);
    assert.deepEqual(await rowCounts(), { ...b2, ir_plan_events: b2.ir_plan_events + 1 });
    assert.equal(Number((await h.db.one(`select from_shift_id from ir_plan_events where patient_id = $1 and via = 'removed'`, [nothing])).from_shift_id), shiftId);
    assert.deepEqual((await h.api('GET /api/ir/shifts/current')).body.earlier.map(x => x.id).sort(), [pasted, nothing].sort());

    // A paste that matches their MRN brings them back onto the list
    const back = await h.api('POST /api/ir/patients', { text: 'MRN: 30011224\nplatelets 140', today: TODAY });
    assert.deepEqual([back.body.is_new, back.body.patient_id, back.body.added_to], [false, pasted, 'Brandt, Ilse']);
    assert.ok(back.body.filed.changes.includes('Added to the current shift'));
    assert.ok((await list()).some(x => x.id === pasted));
    // De-identify is unchanged: a removed patient can still be de-identified, and then nothing brings them back
    assert.equal((await h.api('POST /api/ir/patients/' + nothing + '/deidentify', { confirm: 'IR-0001' })).status, 200);
    assert.ok(![...(await h.api('GET /api/ir/shifts/current')).body.earlier].some(x => x.id === nothing));
    assert.deepEqual(found(await plaintext(), TYPED), []);
  });
});
