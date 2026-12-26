// IR workspace logic that needs no server and no database: the storage
// crypto, token handling, dates, procedure ranking and the built-in rules.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const scrub = require('../scrub');
const S = require('../irstore');
const seed = require('../ir-reference.json');

const KEY = crypto.randomBytes(32).toString('base64');
const ref = { bleeding: seed.bleeding, antibiotics: seed.antibiotics, fasting: seed.fasting };
const procs = seed.procedures.map(p => ({ ...p, brief_op: { findings: p.brief_op_findings, post_plan: p.post_procedure_plan, recontact_for: p.recontact_for }, custom: false, use_count: 0 }));
const gtube = procs.find(p => p.key === 'gtube'), port = procs.find(p => p.key === 'port');
const patient = over => ({ status: 'ready', outpatient: false, sedation: 'Moderate', attending: '', consented: false, complete: false, scrubbed_in: false,
  ...over, facts: S.normFacts({ meds: ['apixaban'], capacity: 'yes', plan: { date: '[DATE_1]', comment: '' }, ...(over && over.facts) }) });

test('storage key: encrypt → decrypt round trip; anything wrong reads as null, never a throw', () => {
  assert.equal(S.setKey('not-a-key'), false);
  assert.equal(S.configured(), false);
  assert.throws(() => S.encryptJson({ a: 1 }), /IR storage key not configured/);
  assert.equal(S.decryptJson(Buffer.from('x'), Buffer.alloc(12), Buffer.alloc(16)), null);
  assert.equal(S.setKey(crypto.randomBytes(16).toString('base64')), false);        // 16 bytes is not enough
  assert.equal(S.setKey(KEY), true);

  const value = { name: { last: 'Whitlock', first: 'Marian' }, mrn: '48213377', dob: '04/02/1948' };
  const e = S.encryptJson(value);
  assert.deepEqual(S.decryptJson(e.ct, e.iv, e.tag), value);
  assert.equal(e.iv.length, 12);
  assert.ok(!e.ct.toString('latin1').includes('Whitlock'));
  assert.notDeepEqual(S.encryptJson(value).ct, e.ct);                               // fresh IV each time
  // Tampered ciphertext, wrong tag, missing parts, another key
  const bent = Buffer.from(e.ct); bent[0] ^= 1;
  assert.equal(S.decryptJson(bent, e.iv, e.tag), null);
  assert.equal(S.decryptJson(e.ct, e.iv, Buffer.alloc(16)), null);
  assert.equal(S.decryptJson(null, e.iv, e.tag), null);
  S.setKey(crypto.randomBytes(32).toString('base64'));
  assert.equal(S.decryptJson(e.ct, e.iv, e.tag), null);
  S.setKey(KEY);
  assert.equal(S.openMap({ map_ct: null }), null);
  const [ct, iv, tag] = S.sealMap({ '[NAME_1]': 'Marian Whitlock' });
  assert.deepEqual(S.openMap({ map_ct: ct, map_iv: iv, map_tag: tag }), { '[NAME_1]': 'Marian Whitlock' });
  assert.deepEqual(S.openExtra({ map_ct: ct, map_iv: iv, map_tag: tag }), { at: null, date: null });

  // Dates ride in the same encrypted blob; only a month is ever kept in the clear
  const [c2, i2, t2] = S.sealMap({}, { at: '2026-12-26T14:03:00.000Z', date: '12/29/2026' });
  const row = { map_ct: c2, map_iv: i2, map_tag: t2 };
  assert.deepEqual(S.openMap(row), {});
  assert.deepEqual(S.openExtra(row), { at: '2026-12-26T14:03:00.000Z', date: '12/29/2026' });
  assert.ok(!Buffer.concat([c2, i2, t2]).toString('latin1').includes('2026'));
  assert.deepEqual(S.openExtra({ map_ct: null }), {});
  const [a1, a2, a3] = S.sealAt('2026-12-26T14:03:00.000Z');
  assert.equal(S.openAt({ at_ct: a1, at_iv: a2, at_tag: a3 }), '2026-12-26T14:03:00.000Z');
  assert.equal(S.openAt({ at_ct: null }), null);
  assert.equal(S.monthOf('2026-12-29'), '2026-12');
  assert.equal(S.monthLabel('2026-12'), '12/2026');
  assert.equal(S.monthLabel(''), '');
});

test('lookup hashes: keyed, normalized, and nothing for an empty value', () => {
  S.setKey(KEY);
  assert.equal(S.mrnHash('4821-3377'), S.mrnHash(' 48213377 '));
  assert.equal(S.nameHash("O'Brien"), S.nameHash('OBRIEN'));
  assert.notEqual(S.mrnHash('48213377'), crypto.createHash('sha256').update('48213377').digest('hex'));   // HMAC, not a bare hash
  assert.equal(S.mrnHash(''), null);
  assert.equal(S.nameHash('  '), null);
  const h = S.mrnHash('48213377');
  S.setKey(crypto.randomBytes(32).toString('base64'));
  assert.notEqual(S.mrnHash('48213377'), h);
  S.setKey(KEY);
});

test('tokens: rebase moves text between redactions; prune, retoken and restore agree', () => {
  const rowMap = { '[NAME_1]': 'Marian Whitlock', '[DATE_2]': '12/29/2026', '[PHONE_1]': '555-201-8890' };
  const state = scrub.newRedaction({ '[NAME_1]': 'Dr. Okafor', '[NAME_2]': 'Marian Whitlock' });
  const text = 'Call [NAME_1] at [PHONE_1] before [DATE_2]; ask [NAME_7].';
  const moved = S.rebase(text, rowMap, state);
  // Same person → the request's own token; an unknown token cannot pass for one of the request's
  assert.equal(moved, 'Call [NAME_2] at [PHONE_1] before [DATE_1]; ask [NAME].');
  assert.equal(S.restore(moved, state.map), 'Call Marian Whitlock at 555-201-8890 before 12/29/2026; ask [NAME].');
  // A row whose map is gone (de-identified) keeps no numbered token at all
  assert.equal(S.rebase(text, null, scrub.newRedaction()), 'Call [NAME] at [PHONE] before [DATE]; ask [NAME].');

  assert.deepEqual(S.pruneMap(moved, state.map), { '[NAME_2]': 'Marian Whitlock', '[PHONE_1]': '555-201-8890', '[DATE_1]': '12/29/2026' });
  assert.deepEqual(S.tokenCounts(moved), { NAME: 1, PHONE: 1, DATE: 1 });

  const raw = 'Marian Whitlock seen 12/29/2026 by Dr. Okafor; [NAME_2] agrees.';
  const again = S.retoken(raw, state.map);
  assert.equal(again, '[NAME_2] seen [DATE_1] by [NAME_1]; [NAME_2] agrees.');
  assert.equal(S.restore(again, state.map), raw.replace('[NAME_2]', 'Marian Whitlock'));
  assert.equal(S.retoken('nothing here', {}), 'nothing here');

  const whole = S.wholeToken('free text nobody verified', state);
  assert.match(whole, /^\[ID_\d+\]$/);
  assert.equal(S.restore(whole, state.map), 'free text nobody verified');
  assert.deepEqual(S.mapStrings({ a: '[NAME_2]', b: ['x', { c: '[DATE_1]' }], n: 3 }, t => S.restore(t, state.map)),
    { a: 'Marian Whitlock', b: ['x', { c: '12/29/2026' }], n: 3 });
});

test('dates: a typed plan date resolves on the server; models only ever get day offsets', () => {
  const today = '2026-12-26';                                   // a Saturday
  assert.equal(S.resolvePlanDate('Tuesday', today), '12/29/2026');
  assert.equal(S.resolvePlanDate('tomorrow', today), '12/27/2026');
  assert.equal(S.resolvePlanDate('saturday', today), '01/02/2027');     // "Saturday" said on a Saturday is next week's
  assert.equal(S.resolvePlanDate('12/29/2026', today), '12/29/2026');
  assert.equal(S.resolvePlanDate('1/4', today), '01/04/2027');
  assert.equal(S.resolvePlanDate('12/28', today), '12/28/2026');
  assert.equal(S.resolvePlanDate('sometime', today), '');
  assert.equal(S.dayOffset('12/29/2026', today), 3);
  assert.equal(S.dayOffset('3/14', today), null);
  assert.equal(S.offsetLabel(3, today), 'D+3 (Tue)');
  assert.equal(S.offsetLabel(-2, today), 'D-2 (Thu)');
  assert.deepEqual(S.dateKeyLines({ '[DATE_1]': '12/29/2026', '[DATE_2]': '3/14', '[NAME_1]': 'x', '[DATE_3]': '12/24/2026' }, today),
    ['[DATE_1] is D+3 (Tue)', '[DATE_3] is D-2 (Thu)']);
  assert.equal(S.expandOffsets('Ready for D+3 (Tue); INR drawn D-2.', today), 'Ready for Tue 12/29/2026; INR drawn Thu 12/24/2026.');
  assert.equal(S.expandOffsets('D+3', today, d => `<${d}>`), 'Tue <12/29/2026>');
  assert.equal(S.todayKey('2026-12-26'), '2026-12-26');
  assert.match(S.todayKey('junk'), /^\d{4}-\d{2}-\d{2}$/);
});

test('procedures: most used first, typing filters, a custom one is saved with nothing assumed', () => {
  const lib = [{ ...port, use_count: 2 }, { ...gtube, use_count: 5 }, ...procs.filter(p => !['port', 'gtube'].includes(p.key))];
  const ranked = S.rankProcedures(lib, '');
  assert.deepEqual(ranked.slice(0, 2).map(p => p.key), ['gtube', 'port']);
  const tail = ranked.slice(2).map(p => p.short_name);
  assert.deepEqual(tail, [...tail].sort((a, b) => a.localeCompare(b)));                 // ties: by short name
  assert.deepEqual(S.rankProcedures(lib, 'PCN').map(p => p.key).sort(), ['pcn_ex', 'pcn_new']);
  assert.deepEqual(S.rankProcedures(lib, 'gastrostomy').map(p => p.key), ['gtube']);    // the full name matches too
  assert.deepEqual(S.rankProcedures(lib, 'zzz'), []);

  const custom = S.customProcedure('  Thoracic   duct embolization ', lib.map(p => p.key));
  assert.deepEqual(custom, { key: 'x_thoracic_duct_embolization', name: 'Thoracic duct embolization', short_name: 'Thoracic duct embolization',
    bleeding_risk: null, suggested_cpt: '', default_sedation: 'Moderate', abx: {}, consent: {}, brief_op: {}, custom: true, use_count: 0 });
  assert.equal(S.customProcedure('Thoracic duct embolization', [custom.key]).key, 'x_thoracic_duct_embolization_2');
  assert.equal(S.findProcedure([...lib, custom], 'thoracic DUCT embolization'), custom);
  assert.equal(S.findProcedure(lib, 'G tube').key, 'gtube');
  assert.equal(S.findProcedure(lib, ''), null);
  // No reference entry → the rules say so instead of guessing
  assert.match(S.readinessLines(patient(), custom, ref)[0], /NO reference entry/);
  assert.deepEqual(S.planLines(patient(), custom, ref).filter(l => /INR|Hold|Antibiotic/.test(l)), []);
  assert.match(S.procedureWording(custom), /none — this procedure was added by the resident/);
});

test('built-in rules: plan lines follow status, bleeding risk, blood thinners and sedation', () => {
  const ready = S.planLines(patient(), gtube, ref);
  assert.equal(ready[0], 'Will plan for percutaneous gastrostomy tube placement with image guidance on [DATE_1].');
  assert.ok(ready.includes('NPO at midnight prior to the procedure.'));
  assert.ok(ready.includes('CBC and PT/INR prior to the procedure. Goal INR 1.5 or less, platelets 50,000 or greater.'));
  assert.ok(ready.includes('Hold apixaban for 4 doses (6 doses if CrCl under 50) prior to the procedure.'));
  assert.ok(ready.some(l => l.startsWith('Antibiotic prophylaxis with cefazolin')));
  assert.ok(ready.includes('Consent to be obtained from patient.'));
  assert.equal(ready[ready.length - 1], 'Will continue to follow.');

  const low = S.planLines(patient({ sedation: 'Local only', consented: true }), port, ref);
  assert.ok(low.includes('Procedure to be done with local anesthetic only. No NPO requirement.'));
  assert.ok(low.includes('Low bleeding risk procedure. No need to hold apixaban.'));
  assert.ok(!low.some(l => /PT\/INR/.test(l)));
  assert.ok(low.includes('Consent obtained from patient.'));

  assert.match(S.planLines(patient({ status: 'pending' }), gtube, ref)[0], /date pending IR suite availability\.$/);
  // Indeterminate: nothing is planned or held, and the note says so
  assert.deepEqual(S.STATUSES, ['ready', 'pending', 'indeterminate', 'deferred', 'signed_off']);
  assert.deepEqual(S.CARRY_DEFAULT, ['ready', 'pending', 'indeterminate']);
  assert.deepEqual(S.planLines(patient({ status: 'indeterminate' }), gtube, ref),
    ['IR plan not yet determined; percutaneous gastrostomy tube placement with image guidance is under consideration.', 'Will continue to follow.']);
  assert.deepEqual(S.planLines(patient({ status: 'indeterminate' }), S.TBD_PROC, ref), ['IR plan not yet determined.', 'Will continue to follow.']);
  assert.equal(S.planShort(patient({ status: 'indeterminate' }), gtube, ref), 'plan not decided yet (G tube under consideration).');
  assert.equal(S.planShort(patient({ status: 'indeterminate' }), S.TBD_PROC, ref), 'plan not decided yet.');
  const deferred = S.planLines(patient({ status: 'deferred', facts: { plan: { date: '', comment: 'febrile, on pressors' } } }), gtube, ref);
  assert.equal(deferred[0], 'No percutaneous gastrostomy tube placement with image guidance at this time, febrile, on pressors.');
  assert.match(deferred[1], /^Please re-contact IR for /);
  const out = S.planLines(patient({ status: 'signed_off', outpatient: true }), port, ref);
  assert.match(out[0], /as an outpatient\.$/);
  assert.equal(out[out.length - 1], 'IR will sign off. Please call with questions.');
  assert.deepEqual(S.planLines(patient({ status: 'signed_off' }), gtube, ref), ['No IR intervention indicated at this time.', 'IR will sign off. Please call with questions.']);

  // A surrogate consents when the patient cannot
  const sur = patient({ facts: { capacity: 'no', contact: { name: '[NAME_2]', rel: 'daughter', phone: '[PHONE_1]' } } });
  assert.ok(S.planLines(sur, gtube, ref).includes("Consent to be obtained from the patient's daughter, [NAME_2] ([PHONE_1])."));
  assert.match(S.planShort(sur, gtube, ref), /^G tube \[DATE_1\], moderate sedation, NPO at MN, needs INR\/CBC, hold apixaban 4 doses.*Needs consent \(daughter \[NAME_2\] \[PHONE_1\]\)\.$/);
});

test('built-in rules: the readiness check reads the thresholds from the reference', () => {
  const at = inr => S.readinessLines(patient({ facts: { labs: { inr, plt: '210' } } }), gtube, ref).find(l => /INR/.test(l));
  assert.match(at(''), /^No INR on file\./);
  assert.match(at('1.4'), /within goal/);
  assert.match(at('1.7'), /attending decision/);
  assert.match(at('2.1'), /ABOVE 1\.8/);
  const lowPlt = S.readinessLines(patient({ facts: { labs: { inr: '1.2', plt: '38' } } }), gtube, ref);
  assert.ok(lowPlt.includes('Platelets 38 are BELOW the threshold of 50.'));
  assert.ok(S.readinessLines(patient(), port, ref).includes('apixaban: do not withhold.'));
  assert.ok(S.readinessLines(patient({ facts: { capacity: 'no' } }), gtube, ref).includes('The patient cannot consent and no surrogate is on file.'));
  // The reference block rides in system prompts, so it must not trip an identifier pattern
  assert.deepEqual(scrub.patternScrub(S.referenceText(ref, procs)).counts, {});
});

test('prompts sent with every IR request carry nothing an identifier pattern would catch', () => {
  for (const prompt of [S.FILE_SYSTEM, S.OVERVIEW_SYSTEM, S.CHAT_SYSTEM]) assert.deepEqual(scrub.patternScrub(prompt).counts, {});
  for (const p of procs) assert.deepEqual(scrub.patternScrub(S.procedureWording(p)).counts, {}, p.key);
});

test('File it: the model answer is sanitized, then merged without losing what was on file', () => {
  const ex = S.parseFile({ slot: 'nonsense', patient: { name: '[NAME_1]', sex: 'F' },
    fields: { age: 78, labs: { inr: '1.4', inr_date: '[DATE_2]', plt: '210' }, meds_add: ['apixaban', ''], capacity: 'maybe',
      imaging: [{ study: 'CT abdomen', finding: 'No free air' }, {}], contact: { name: '[NAME_2]', rel: 'daughter' } },
    plan: { status: 'Signed Off', outpatient: 'true', sedation: 'moderate', consented: 'false' } });
  assert.equal(ex.slot, 'other');
  assert.equal(ex.patient.sex, 'female');
  assert.equal(ex.fields.age, '78');
  assert.equal(ex.fields.capacity, '');
  assert.equal(ex.fields.imaging.length, 1);
  assert.deepEqual(ex.plan, { status: 'signed_off', outpatient: true, procedure: '', date: '', sedation: 'Moderate', attending: '', consented: false, comment: '' });
  assert.equal(S.parseFile(null).slot, 'other');
  assert.equal(S.parseFile({ plan: { consented: '' } }).plan.consented, null);

  const before = S.normFacts({ age: '77', meds: ['warfarin'], contact: { name: '[NAME_2]', rel: '', phone: '[PHONE_1]' }, labs: { hgb: '9.8' } });
  const { facts, changed } = S.mergeFacts(before, ex);
  assert.equal(facts.age, '78');
  assert.deepEqual(facts.meds, ['warfarin', 'apixaban']);
  assert.deepEqual(facts.labs, { hgb: '9.8', plt: '210', inr: '1.4', inr_date: '[DATE_2]' });
  assert.deepEqual(facts.contact, { name: '[NAME_2]', rel: 'daughter', phone: '[PHONE_1]' });      // same person: the phone on file stays
  assert.deepEqual(changed, ['Age and sex', 'Labs', 'INR', 'Imaging', 'Blood thinners', 'Consent contact']);
  assert.equal(before.age, '77');                                                                   // the input is not mutated
  // Filing the same thing twice changes nothing
  assert.deepEqual(S.mergeFacts(facts, ex).changed, []);
  const stopped = S.mergeFacts(facts, S.parseFile({ fields: { meds_stop: ['Warfarin'] } }));
  assert.deepEqual(stopped.facts.meds, ['apixaban']);
  assert.deepEqual(stopped.changed, ['Blood thinners stopped']);
});

test('Overview: bullets are cleaned, capped, and keep their identity when tokens are renumbered', () => {
  const bullets = S.parseOverview({ bullets: [
    { kind: 'red_flag', text: '- INR 2.1 is above the threshold.' }, { kind: 'weird', text: 'No attending is set.' },
    { kind: 'need', text: 'no attending is set.' }, { kind: 'pending', text: '' },
    ...Array.from({ length: 10 }, (_, i) => ({ kind: 'pending', text: `Step ${i}` }))] });
  assert.equal(bullets.length, 8);
  assert.deepEqual(bullets.slice(0, 2).map(b => [b.kind, b.text]), [['red_flag', 'INR 2.1 is above the threshold.'], ['need', 'No attending is set.']]);
  assert.equal(S.bulletHash('Call [NAME_2] at [PHONE_1].'), S.bulletHash('call [NAME_5] at [PHONE_3]'));
  assert.notEqual(S.bulletHash('Call [NAME_2].'), S.bulletHash('Call [PHONE_2].'));
  assert.deepEqual(S.parseOverview(null), []);
  const fb = S.feedbackText([{ rating: 'down', text: 'No attending is set.', note: 'always known' }, { rating: 'up', text: 'INR is above goal.', note: '' }]);
  assert.match(fb, /NOT USEFUL[\s\S]*- No attending is set\. \(resident's note: always known\)[\s\S]*USEFUL[\s\S]*- INR is above goal\./);
  assert.equal(S.feedbackText([]), '');
});

test('case log and note versions: copy-as-table columns, lines changed before copying', () => {
  const table = S.caseTable([{ case_date: '12/29/2026', procedure_name: 'G tube', cpt: '49440', attending: 'Okafor', role: 'First assistant',
    site: 'Main', patient_type: 'Adult', went: 'Fine.\nNo issues.', learned: '' }]).split('\n');
  assert.equal(table[0], 'Date\tProcedure\tCPT\tAttending\tRole\tSite\tPatient type\tHow it went\tWhat I learned');
  assert.equal(table[1], '12/29/2026\tG tube\t49440\tOkafor\tFirst assistant\tMain\tAdult\tFine. No issues.\t');
  assert.deepEqual(S.linesChanged('a\nb\nc', 'a\nB\nc\nd'), { changed: 2, total: 4 });
  assert.deepEqual(S.linesChanged('a\nb', 'a\nb'), { changed: 0, total: 2 });
});
