const test = require('node:test');
const assert = require('node:assert/strict');
const ir = require('../ir');
const scrub = require('../scrub');
const claude = require('../claude');

// ---- Test doubles ----
// The redaction the server runs (redactReversible), with the model pass
// replaced by a fixed list of names it "found". Everything else is the real
// scrub.js: pattern pass, YEARLESS_DATE, indexed tokens, the map.
function redactWith(names = [], { ok = true } = {}) {
  return async texts => {
    const state = scrub.newRedaction();
    const out = {};
    for (const [k, v] of Object.entries(texts)) out[k] = v ? scrub.patternRedact(v, state, [scrub.YEARLESS_DATE]) : v;
    const reps = names.map(n => ({ original: n, replacement: '[NAME]' }));
    for (const k of Object.keys(out)) if (out[k]) out[k] = scrub.applyReplacementsReversible(out[k], reps, state).text;
    return { texts: out, map: state.map, ok };
  };
}
// A model that records what it was sent and answers with whatever the test
// scripts — given the payload, so it can echo the tokens it "saw".
function modelWith(answer) {
  const calls = [];
  const complete = async req => {
    calls.push(req);
    return { text: typeof answer === 'function' ? answer(req) : answer, model: 'stub', fallback: false };
  };
  return { calls, complete };
}
const three = (note, confirm = 'None', disc = 'None') =>
  `===NOTE===\n${note}\n===TO CONFIRM===\n${confirm}\n===DISCREPANCIES===\n${disc}`;
const T = key => ir.DEFAULT_BY_KEY[key];

const HP = 'Patient: Jane Doe   MRN: 12345678\nAdmitted 03/14/2026. 67-year-old woman with cirrhosis and ascites, seen by Dr. Patel.\nIR consulted for paracentesis.';
const LABS = 'Collected March 15, 2026: INR 1.4, Plt 88, Hgb 9.1. Repeat due March 16.';

test('consult: outbound payload holds only tokens and the slot headers', async () => {
  const model = modelWith(req => three('HPI: 67-year-old woman admitted [DATE_1].\nCase was discussed with Dr. ***.'));
  await ir.run({
    template: T('consult'),
    sources: [{ slot: 'labs', text: LABS }, { slot: 'hp', text: HP }],
    instruction: ''
  }, { redact: redactWith(['Jane Doe']), complete: model.complete });

  const { system, message } = model.calls[0];
  // Planted identifiers: a name, an MRN, and dates in two formats
  for (const planted of ['Jane Doe', '12345678', '03/14/2026', 'March 15, 2026', 'March 16', 'Patel']) {
    assert.ok(!message.includes(planted), `payload leaked ${planted}`);
    assert.ok(!system.includes(planted), `system leaked ${planted}`);
  }
  assert.match(message, /^=== H&P ===\n/);                 // slot order is fixed, not paste order
  assert.match(message, /\n\n=== LABS ===\n/);
  assert.match(message, /Patient: \[NAME_\d+\]\s+MRN: \[MRN_1\]/);
  assert.match(message, /Admitted \[DATE_\d+\]/);
  assert.match(message, /Collected \[DATE_\d+\]/);
  assert.match(message, /67-year-old/);                     // ages under 90 pass through
  assert.match(message, /EMPTY SECTIONS \(nothing was pasted for these\): PROGRESS NOTES, IMAGING, PRIOR IR NOTES, MY EXAM/);
  // The real outbound guard accepts the whole thing: tokens, ***, headers
  assert.doesNotThrow(() => claudeGuard(system, message));
});

// claude.js's guard is the identifier-pattern scan; run the same scan here
function claudeGuard(system, message) {
  for (const t of [system, message]) {
    const types = Object.keys(scrub.patternScrub(t).counts);
    if (types.length) throw new Error('guard: ' + types.join(','));
  }
}

test('the outbound guard permits *** and the pipeline tokens, and still catches identifiers', () => {
  for (const key of Object.keys(ir.DEFAULT_BY_KEY)) {
    for (const v of [null, ...(T(key).variants || [])]) {
      assert.deepEqual(scrub.patternScrub(ir.buildSystem(T(key), v)).counts, {}, `${key} system prompt trips the guard`);
      assert.deepEqual(scrub.patternScrub(ir.buildSystem(T(key), v, { revise: true })).counts, {});
    }
  }
  assert.deepEqual(scrub.patternScrub('MRN: *** · Dr. *** · [MRN_2] vs [MRN_1] on [DATE_12] · Dr. [NAME_3] · [AGE_1]').counts, {});
  assert.ok(scrub.patternScrub('MRN 12345678').counts.MRN);
  assert.equal(typeof claude.generate, 'function');
});

test('identifiers are restored in the NOTE', async () => {
  const model = modelWith(req => {
    const pt = /Patient: (\[NAME_\d+\])/.exec(req.message)[1];
    return three(`Patient ${pt}, MRN [MRN_1], admitted [DATE_1]. Labs [DATE_2].`);
  });
  const out = await ir.run({ template: T('consult'), sources: [{ slot: 'hp', text: HP }, { slot: 'labs', text: LABS }] },
    { redact: redactWith(['Jane Doe']), complete: model.complete });
  assert.equal(out.note, 'Patient Jane Doe, MRN 12345678, admitted 03/14/2026. Labs March 15, 2026.');
  assert.deepEqual(out.discrepancies, []);
});

test('two MRNs across H&P and a progress note: DISCREPANCIES shows both real values with their sections', async () => {
  const sources = [
    { slot: 'hp', text: 'MRN 12345678. 67-year-old with a perihepatic abscess.' },
    { slot: 'progress', text: 'MRN: 87654321. Drain output 40 mL.' }
  ];
  // (a) the model reports the conflict on tokens → restored to real values
  const reported = modelWith(three('Subjective: drain check.', 'None', '- MRN: [MRN_1] in H&P, [MRN_2] in PROGRESS NOTES'));
  let out = await ir.run({ template: T('progress'), variantKey: 'drain', sources }, { redact: redactWith(), complete: reported.complete });
  assert.deepEqual(out.discrepancies, ['MRN: 12345678 in H&P, 87654321 in PROGRESS NOTES']);
  assert.match(reported.calls[0].system, /PROCEDURE CONTEXT — Drain or cholecystostomy check/);
  // (b) the model misses it → the server reports it anyway, from the tokens
  const missed = modelWith(three('Subjective: drain check.'));
  out = await ir.run({ template: T('progress'), sources }, { redact: redactWith(), complete: missed.complete });
  assert.deepEqual(out.discrepancies, ['MRN: 12345678 in H&P, 87654321 in PROGRESS NOTES']);
});

test('the same date in two formats is flagged to the model as one date, not a conflict', async () => {
  const model = modelWith(three('x'));
  await ir.run({ template: T('consult'), sources: [
    { slot: 'hp', text: 'Admitted 03/14/2026.' }, { slot: 'labs', text: 'Drawn March 14, 2026.' }
  ] }, { redact: redactWith(), complete: model.complete });
  assert.match(model.calls[0].message, /\[DATE_1\] and \[DATE_2\] are the SAME calendar date/);
});

test('no labs slot and no attending: *** and TO CONFIRM entries, never a made-up value', async () => {
  // The model misbehaves on purpose: it lifts a physician from the H&P into
  // the attending slots. Labs it leaves as ***, as instructed.
  const model = modelWith(req => {
    const doc = /seen by (\[NAME_\d+\])/.exec(req.message)[1];
    return three(
      'HPI: 67-year-old woman with cirrhosis, IR asked for paracentesis.\nLabs: ***\n' +
      `ATTENDING(S): ${doc}\nCase was discussed with Dr. ${doc}.`,
      '- No labs provided — Labs section is ***');
  });
  const out = await ir.run({ template: T('consult'), sources: [{ slot: 'hp', text: HP }], instruction: 'holding off given septic shock' },
    { redact: redactWith(['Jane Doe']), complete: model.complete });
  assert.match(model.calls[0].message, /EMPTY SECTIONS[^\n]*LABS/);
  assert.match(model.calls[0].message, /RESIDENT'S INSTRUCTION: holding off given septic shock/);
  assert.match(out.note, /^Labs: \*\*\*$/m);
  assert.match(out.note, /^ATTENDING\(S\): Dr\. \*\*\*$/m);
  assert.match(out.note, /^Case was discussed with Dr\. \*\*\*\.$/m);
  assert.ok(!out.note.includes('Patel'), 'a physician from the sources reached the attending slot');
  assert.ok(out.to_confirm.includes('No labs provided — Labs section is ***'));
  assert.ok(out.to_confirm.some(l => /Attending: a name was removed/.test(l)));
});

test('the attending named in the instruction is used; a relative in "discussed with" is not an attending', async () => {
  const model = modelWith(req => {
    const tok = /attending (\[NAME_\d+\])/.exec(req.message)[1];
    const rel = /Daughter (\[NAME_\d+\])/.exec(req.message)[1];
    return three(`ATTENDING(S): Dr. ${tok}\nCase was discussed with ${tok}.\nPlan discussed with ${rel} and the patient.`);
  });
  const out = await ir.run({ template: T('brief_op'), sources: [{ slot: 'exam', text: 'Daughter Mary Jones at bedside. Paracentesis done.' }],
    instruction: 'attending Dr. Al-Khafaji' }, { redact: redactWith(['Mary Jones']), complete: model.complete });
  assert.ok(!model.calls[0].message.includes('Al-Khafaji'));
  assert.match(out.note, /^ATTENDING\(S\): Dr\. Al-Khafaji$/m);        // no "Dr. Dr."
  assert.match(out.note, /^Case was discussed with Dr\. Al-Khafaji\.$/m);
  assert.match(out.note, /Plan discussed with Mary Jones and the patient\./);
  assert.ok(!out.to_confirm.some(l => /Attending/.test(l)));
});

test('a source date with no year renders *** in the note and is listed under TO CONFIRM', async () => {
  const model = modelWith(three('PROCEDURE DATE: [DATE_2]\nAdmitted [DATE_1].', 'None', '- Dates: [DATE_1] in H&P, [DATE_2] in MY EXAM'));
  const out = await ir.run({ template: T('brief_op'), sources: [
    { slot: 'hp', text: 'Admitted 3/14/26.' }, { slot: 'exam', text: 'Drain placed March 16 under US.' }
  ] }, { redact: redactWith(), complete: model.complete });
  assert.equal(out.note, 'PROCEDURE DATE: ***\nAdmitted 3/14/26.');
  assert.ok(out.to_confirm.some(l => l.includes('"March 16"') && l.includes('***')));
  // DISCREPANCIES shows what the source actually says
  assert.deepEqual(out.discrepancies, ['Dates: 3/14/26 in H&P, March 16 in MY EXAM']);
});

test('a relative date word the redaction tokenized goes back as written', () => {
  const f = ir.finalize({ parsed: ir.parseOutput(three('Paracentesis [DATE_1]; recheck [DATE_2].')),
    map: { '[DATE_1]': 'tomorrow', '[DATE_2]': 'Dec 18' } });
  assert.equal(f.note, 'Paracentesis tomorrow; recheck ***.');
  assert.equal(f.to_confirm.length, 1);
});

test('an invented token never reaches the note', async () => {
  const model = modelWith(three('MRN: [MRN_7]\nSeen by [PHYSICIAN NAME].'));
  const out = await ir.run({ template: T('summary'), sources: [{ slot: 'hp', text: 'No identifiers here.' }] },
    { redact: redactWith(), complete: model.complete });
  assert.equal(out.note, 'MRN: ***\nSeen by ***.');
  assert.equal(out.to_confirm.filter(l => /unknown placeholder/.test(l)).length, 2);
});

test('revise: the current note goes out redacted, comes back whole, and keeps its attending', async () => {
  const note = 'ATTENDING(S): Dr. Al-Khafaji\nPatient Jane Doe, MRN 12345678.\nPLAN:\n- ***';
  const model = modelWith(req => three(req.message.split('\n\nREVISION')[0].replace('=== CURRENT NOTE ===\n', '').replace('- ***', '- Drain to gravity')));
  const out = await ir.run({ template: T('brief_op'), reviseNote: note, instruction: 'plan: drain to gravity' },
    { redact: redactWith(['Jane Doe']), complete: model.complete });
  const { system, message } = model.calls[0];
  for (const planted of ['Jane Doe', '12345678', 'Al-Khafaji']) assert.ok(!message.includes(planted));
  assert.match(system, /REVISION MODE/);
  assert.equal(out.note, note.replace('- ***', '- Drain to gravity'));
  assert.equal(out.discrepancies, null);          // not re-checked without sources
  await assert.rejects(ir.run({ template: T('brief_op'), reviseNote: note, instruction: '' },
    { redact: redactWith(), complete: model.complete }), /Say what to change/);
});

test('parser: tolerant of heading styles, keeps ***, strips markdown, flags an unstructured answer', () => {
  const p = ir.parseOutput('**NOTE**\n**Labs:** ***\n# Plan\n- hold\n\nTO CONFIRM:\n1. Labs are ***\n\nDISCREPANCIES\nNone.');
  assert.equal(p.note, 'Labs: ***\nPlan\n- hold');
  assert.deepEqual(p.toConfirm, ['Labs are ***']);
  assert.deepEqual(p.discrepancies, []);
  const u = ir.parseOutput('Just a note with no markers.');
  assert.equal(u.unstructured, true);
  const f = ir.finalize({ parsed: u, map: {} });
  assert.ok(f.to_confirm.some(l => /three-part format/.test(l)));
});

test('every seeded document type builds a prompt from its record; empty sources are refused', async () => {
  assert.deepEqual(ir.DEFAULT_TEMPLATES.map(t => t.key), ['consult', 'progress', 'brief_op', 'op_note', 'summary']);
  for (const t of ir.DEFAULT_TEMPLATES) {
    const s = ir.buildSystem(t, null);
    assert.ok(s.startsWith(ir.IR_SYSTEM));
    assert.ok(s.includes(t.body) && s.includes('===DISCREPANCIES==='));
  }
  // An edited record changes the prompt — templates are data, not code
  const edited = { ...T('brief_op'), body: 'CUSTOM LINE: <x>' };
  assert.ok(ir.buildSystem(edited, null).includes('CUSTOM LINE: <x>'));
  assert.ok(!ir.buildSystem(edited, null).includes('VIR BRIEF OP NOTE'));
  assert.deepEqual(T('progress').variants.map(v => v.label),
    ['G tube check', 'Drain or cholecystostomy check', 'Nephrostomy check', 'Groin/access site check', 'Post-embolization', 'Generic']);
  await assert.rejects(ir.run({ template: T('consult'), sources: [{ slot: 'hp', text: '   ' }, { slot: 'bogus', text: 'x' }] },
    { redact: redactWith(), complete: modelWith('x').complete }), /Paste at least one source/);
});

test('several pastes in one slot are numbered', () => {
  const e = ir.normalizeSources([{ slot: 'progress', text: 'a' }, { slot: 'progress', text: 'b' }, { slot: 'hp', text: 'c' }]);
  assert.deepEqual(e.map(x => x.header), ['H&P', 'PROGRESS NOTES (1 of 2)', 'PROGRESS NOTES (2 of 2)']);
});
