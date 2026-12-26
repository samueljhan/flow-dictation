// DR-side behaviour that needs the real server and a database.
// Skipped unless a throwaway Postgres is available (see test-support/harness.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const harness = require('../test-support/harness');

test('DR integration', { skip: harness.skip }, async t => {
  const h = await harness.start();
  t.after(() => h.stop());

  await t.test('scheduled scrub: CHAT_SCRUB_ENABLED unset → 200 {disabled:true}, no rows change, no model call', async () => {
    // A message far older than CHAT_SCRUB_IDLE_DAYS that the job would rewrite
    const stale = 'Seen by Dr. Patel on 03/14/2026, MRN 12345678.';
    await h.db.query(
      `insert into assist_messages (chat_id, role, content, action_type, created_at)
       select id, 'user', $1, 'freeform', now() - interval '90 days' from assist_chats limit 1`, [stale]);
    const before = await h.db.many(`select id, content, scrubbed_at from assist_messages order by id`);
    assert.equal(before.length, 1);
    const m = h.mark();

    const r = await h.api('POST /api/chats/scrub-inactive');
    assert.equal(r.status, 200);
    assert.equal(r.body.disabled, true);
    assert.equal(r.body.due, undefined);

    assert.deepEqual(await h.db.many(`select id, content, scrubbed_at from assist_messages order by id`), before);
    assert.equal(before[0].content, stale);
    assert.equal(before[0].scrubbed_at, null);
    assert.equal(h.since(m).length, 0);
    assert.equal(h.calls.redact.length, m.r);
  });

  await t.test('DR/IR switch: side and last tab on each side persist; junk is normalised', async () => {
    assert.equal((await h.api('GET /api/ui-state')).body.ui_state, null);
    const put = await h.api('PUT /api/ui-state', { mode: 'ir', dr_tab: 'final', ir_tab: 'ir-case-log' });
    assert.deepEqual(put.body.ui_state, { mode: 'ir', dr_tab: 'final', ir_tab: 'ir-case-log' });
    assert.deepEqual((await h.api('GET /api/ui-state')).body.ui_state, { mode: 'ir', dr_tab: 'final', ir_tab: 'ir-case-log' });
    // An IR tab can't be stored as the DR tab, and the preferences text is untouched
    const before = (await h.api('GET /api/preferences')).body.content;
    const bad = await h.api('PUT /api/ui-state', { mode: 'x', dr_tab: 'ir-list', ir_tab: 'settings' });
    assert.deepEqual(bad.body.ui_state, { mode: 'dr', dr_tab: 'assist', ir_tab: 'ir-patients' });
    assert.equal((await h.api('GET /api/preferences')).body.content, before);
    assert.ok(before.length > 0);
  });

  // ---- Corner chat (DR): a second view of the ONE Assist conversation ----
  const report = (id, study, minutesAgo) => h.db.query(
    `insert into reports (id, study_type, raw_text, draft_text, created_at)
     values ($1, $2, 'raw', $3, now() - ($4::int * interval '1 minute'))`,
    [id, study, `EXAMINATION: ${study}\nPATIENT: Jane Doe MRN 12345678\n\nFINDINGS:\nDilated appendix measuring 11 mm (${id}).\n\nIMPRESSION:\nAcute appendicitis.`, minutesAgo]);

  await t.test('recent scans: GET /api/reports?limit=N returns the newest N; no limit is unchanged', async () => {
    await report('R-AAAAA2', 'CT abdomen pelvis', 30);
    await report('R-AAAAA3', 'CT head', 20);
    await report('R-AAAAA4', 'Chest X-ray', 10);
    const two = (await h.api('GET /api/reports?limit=2')).body.reports;
    assert.deepEqual(two.map(r => r.id), ['R-AAAAA4', 'R-AAAAA3']);
    assert.equal(two[0].study_type, 'Chest X-ray');
    assert.ok(two[0].created_at);
    assert.equal(two[0].draft_text, undefined);                       // list columns only
    assert.equal((await h.api('GET /api/reports')).body.reports.length, 3);
    assert.equal((await h.api('GET /api/reports?limit=junk')).body.reports.length, 3);
  });

  await t.test('mirror: the dropdown\'s reference is what /api/assist uses, and a corner-chat exchange is in GET /api/assist/messages', async () => {
    const irBefore = await h.counts(n => n.startsWith('ir_'));
    // Picking a scan in the corner chat is PUT /api/assist/reference — the Assist page's own call
    const put = await h.api('PUT /api/assist/reference', { report_id: 'R-AAAAA2' });
    assert.equal(put.status, 200);
    assert.equal(put.body.reference.id, 'R-AAAAA2');
    assert.equal((await h.api('GET /api/assist/reference')).body.reference.id, 'R-AAAAA2');

    // The corner chat's send: free text through /api/assist, then the exchange is stored
    h.model.names = ['Jane Doe'];
    h.model.answer = () => 'Yes — an 11 mm appendix with stranding fits.';
    const m = h.mark();
    const question = 'Is this appendicitis? Asked for Jane Doe, MRN 12345678, seen 03/14/2026.';
    const a = await h.api('POST /api/assist', { action: null, message: question, references: false, template: null });
    assert.equal(a.status, 200);
    assert.equal(a.body.referenced_report_id, 'R-AAAAA2');
    const sent = h.since(m).filter(c => /appendix/.test(c.system + c.message));
    assert.ok(sent.length >= 1, 'the model call carried the referenced report');
    assert.ok(sent.some(c => c.system.includes('R-AAAAA2')), 'findings of the picked report, not another one');
    for (const c of h.since(m).filter(c => c.provider === 'claude')) {
      for (const planted of ['Jane Doe', '12345678', '03/14/2026']) {
        assert.ok(!(c.system + c.message).includes(planted), `Claude payload leaked ${planted}`);
      }
    }
    const save = await h.api('POST /api/assist/messages', {
      user_text: question, assistant_text: a.body.text, action_type: 'freeform', referenced_report_id: a.body.referenced_report_id
    });
    assert.equal(save.status, 200);

    // What the Assist page reads back
    const msgs = (await h.api('GET /api/assist/messages')).body.messages.filter(x => x.action_type === 'freeform' && x.referenced_report_id);
    assert.deepEqual(msgs.map(x => x.role), ['user', 'assistant']);
    assert.equal(msgs[0].content, question);
    assert.equal(msgs[1].content, 'Yes — an 11 mm appendix with stranding fits.');
    assert.equal(msgs[0].referenced_report_id, 'R-AAAAA2');

    // "No report" detaches for both views
    await h.api('PUT /api/assist/reference', { report_id: null });
    const m2 = h.mark();
    const b = await h.api('POST /api/assist', { action: null, message: 'And without the report?', references: false, template: null });
    assert.equal(b.body.referenced_report_id, undefined);
    assert.ok(!h.since(m2).some(c => /Dilated appendix/.test(c.system)));

    // Separation, DR → IR: none of this wrote to an ir_* table
    assert.deepEqual(await h.counts(n => n.startsWith('ir_')), irBefore);
  });

  await t.test('scheduled scrub still refuses an unauthenticated caller', async () => {
    const r = await h.api('POST /api/chats/scrub-inactive', undefined, { auth: false });
    assert.equal(r.status, 401);
  });
});
