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

  await t.test('scheduled scrub still refuses an unauthenticated caller', async () => {
    const r = await h.api('POST /api/chats/scrub-inactive', undefined, { auth: false });
    assert.equal(r.status, 401);
  });
});
