// Claude via the Anthropic FIRST-PARTY API for Flow Dictation. Mirrors
// gemini.js's generate() contract — same inputs (Gemini-shaped contents),
// same outputs ({text, usage, finishReason, served}) — so the server's call
// layer routes by model prefix without caring which provider answers.
//
// THE CONTRACT THIS CLIENT ENFORCES: Claude is outside the GCP BAA boundary,
// so it must NEVER receive PHI. The server's pipeline reversibly redacts
// identifiers BEFORE calling here; this module is the last line of defense,
// not the pipeline:
//   1. Callers must pass deidentified: true — set only by the redaction
//      pipeline (and the selftest). Any other call path throws.
//   2. Every user-message text is scanned before sending: anything the scrub
//      patterns still match (dates, MRNs, phones) means redaction was skipped
//      or failed — the call throws PHI_GUARD and the caller falls back to
//      Gemini, which the BAA covers.
//   3. Section-based tasks (review, impression, reword, describe, synthesize)
//      send ONLY redacted findings/impression + study type; for those, a
//      non-findings section heading (EXAMINATION, CLINICAL HISTORY, ...) also
//      trips the guard — it means section extraction was skipped. Whole-text
//      tasks (proofread, fullreport, chat) legitimately carry full-report
//      structure through the redaction pass, so they assert
//      redactedFullText: true, which skips ONLY the heading proxy — the
//      identifier-pattern check above always runs.
// System prompts are exempt from the heading check (exemplar reports
// legitimately show report structure; the server pattern-scrubs them), but
// not from the identifier-pattern check.
//
// Auth: ANTHROPIC_API_KEY (Secret Manager in production, injected as an env
// var). No Google credentials involved.
const Anthropic = require('@anthropic-ai/sdk');
const scrub = require('./scrub');

const configured = !!process.env.ANTHROPIC_API_KEY;
const client = configured ? new Anthropic() : null;

// Report sections that must never reach Claude. FINDINGS/IMPRESSION are
// absent on purpose — they are the two sections the pipeline sends. The
// colon is required so heading-like prose at a line start ("Comparison with
// prior shows...") doesn't trip the guard — real headings take "WORD:" form.
const FORBIDDEN_HEADINGS = /^[ \t]*(?:\*\*)?[ \t]*(EXAMINATION|EXAM|CLINICAL HISTORY|CLINICAL INDICATION|INDICATION|HISTORY|TECHNIQUE|COMPARISON|PROCEDURE|PATIENT|DOB|MRN|ACCESSION)[ \t]*(?:\*\*)?[ \t]*:/im;

// Exposed so a caller assembling a section-based payload from conversation
// history can drop turns that carry report structure (an earlier Generate
// Report answer) instead of tripping the guard on the whole request.
const hasReportHeadings = text => FORBIDDEN_HEADINGS.test(String(text || ''));

function guardError(detail) {
  const err = new Error(`De-identification guard refused this Claude call (${detail}) — falling back is the caller's job`);
  err.code = 'PHI_GUARD';
  return err;
}

// Throws unless the text is plausibly de-identified. checkHeadings is off for
// system prompts (see above).
function assertDeidentified(text, { checkHeadings }) {
  if (typeof text !== 'string' || !text) return;
  if (checkHeadings && FORBIDDEN_HEADINGS.test(text)) {
    throw guardError('payload contains a report section outside findings/impression');
  }
  const counts = scrub.patternScrub(text).counts;
  const types = Object.keys(counts);
  if (types.length) {
    // Types only — never the matched text
    throw guardError(`identifier patterns still present: ${types.join(', ')}`);
  }
}

function refusal(detail) {
  const err = new Error('This request was declined by the model’s safety filters. Try rephrasing it.');
  err.isRefusal = true;
  err.detail = detail;
  return err;
}

// Effort is the same latency lever as on Gemini, expressed Claude's way:
// adaptive thinking + output_config.effort. Thinking is never disabled —
// disabling it on opus-5 has known failure modes (tool-call text leakage);
// 'low' effort is the sanctioned cheap/fast setting. opus-5 runs adaptive by
// default when `thinking` is omitted; sonnet-4-6 needs it set explicitly.
function requestConfig(model, effort) {
  const cfg = {};
  if (!/opus-5/.test(model)) cfg.thinking = { type: 'adaptive' };
  if (effort === 'low' || effort === 'medium' || effort === 'high') {
    cfg.output_config = { effort };
  }
  return cfg;
}

// Gemini finish reasons are the server's lingua franca ('STOP', 'MAX_TOKENS');
// map Claude's stop reasons onto them so downstream checks work unchanged.
function toFinishReason(stopReason) {
  switch (stopReason) {
    case 'end_turn':
    case 'stop_sequence': return 'STOP';
    case 'max_tokens': return 'MAX_TOKENS';
    default: return String(stopReason || 'STOP').toUpperCase();
  }
}

/**
 * One Claude call, gemini.generate-shaped.
 *   model          claude-* id (bare first-party id)
 *   system         system instruction text — a string, or an array of strings
 *                  sent as consecutive blocks, each a prompt-cache breakpoint
 *   contents       Gemini-shaped [{role:'user'|'model', parts:[{text}]}]
 *   maxTokens      output ceiling hint — floored at 16000 (see below)
 *   effort         'low' | 'medium' | 'high' | undefined
 *   deidentified   REQUIRED true — only the redaction pipeline sets it
 *   redactedFullText  true for whole-text tasks (proofread/fullreport/chat):
 *                  the payload passed whole-document reversible redaction, so
 *                  report-structure headings are expected — the heading guard
 *                  is skipped, the identifier-pattern guard still applies
 *   responseSchema ACCEPTED BUT UNUSED: Claude paths rely on prompt-for-JSON
 *                  + fence-strip + the server's substring validation (the
 *                  real guarantee)
 *   grounding      true adds Anthropic's web search server tool
 *                  (web_search_20260209 — Opus/Sonnet 4.6+): searches run on
 *                  Anthropic's servers, citations come back on the text
 *                  blocks, and usage.search_count reports billable searches
 * Returns { text, usage, finishReason, served, grounding } — grounding is
 * { citations: [{url, title}] } when web search produced any, else null.
 * Throws PHI_GUARD when the payload fails the de-identification checks,
 * and an error with isRefusal=true when Claude declines.
 */
async function generate({ model, system, contents, maxTokens, effort, deidentified, redactedFullText, grounding }) {
  if (!configured) throw new Error('ANTHROPIC_API_KEY is not set — Claude routing unavailable');
  if (deidentified !== true) {
    throw guardError('caller did not assert a de-identified payload');
  }
  const messages = (contents || []).map(c => ({
    role: c.role === 'model' ? 'assistant' : 'user',
    content: (c.parts || []).map(p => p.text).join('')
  }));
  // Claude requires the first message to be 'user'
  while (messages.length && messages[0].role !== 'user') messages.shift();

  for (const m of messages) assertDeidentified(m.content, { checkHeadings: redactedFullText !== true });
  // system: one string, or an ordered list of blocks. Each block is its own
  // cache breakpoint, so a stable prefix (playbook + knowledge + preferences)
  // still hits when a later block (the referenced report) changes.
  const systemBlocks = (Array.isArray(system) ? system : [system]).filter(t => typeof t === 'string' && t);
  for (const t of systemBlocks) assertDeidentified(t, { checkHeadings: false });

  const req = {
    model,
    // Thinking tokens count toward max_tokens on Claude (unlike Gemini's
    // separate budget), so the Gemini-sized ceilings would truncate mid-answer.
    // max_tokens is a cap, not spend — floor it well clear of any real output.
    max_tokens: Math.max(maxTokens || 0, 16000),
    // cache_control restores prompt caching for the static knowledge-layer
    // block: the composed system prompt is byte-stable per action + study type
    // (memoised server-side), so caching the whole block as the prefix works.
    // 5m ephemeral TTL; cache writes bill at 1.25x and reads at 0.1x input.
    ...(systemBlocks.length
      ? { system: systemBlocks.map(text => ({ type: 'text', text, cache_control: { type: 'ephemeral' } })) }
      : {}),
    ...(grounding ? { tools: [{ type: 'web_search_20260209', name: 'web_search', max_uses: 5 }] } : {}),
    ...requestConfig(model, effort)
  };

  // Server tools run in a server-side sampling loop that can hit its
  // iteration cap mid-turn (stop_reason 'pause_turn'); resending the turn
  // with the assistant content appended resumes it. Bounded so a stuck turn
  // can't loop forever. Without grounding there are no server tools and the
  // first round is the only round.
  let convo = messages;
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, searches: 0 };
  const textParts = [];
  const cites = [];
  let r;
  for (let round = 0; round < 4; round++) {
    r = await client.messages.create({ ...req, messages: convo });
    const u = r.usage || {};
    totals.input += u.input_tokens || 0;
    totals.cacheRead += u.cache_read_input_tokens || 0;
    totals.cacheWrite += u.cache_creation_input_tokens || 0;
    totals.output += u.output_tokens || 0;
    totals.searches += (u.server_tool_use && u.server_tool_use.web_search_requests) || 0;
    for (const b of r.content || []) {
      if (b.type === 'text' && typeof b.text === 'string') {
        textParts.push(b.text);
        for (const c of b.citations || []) {
          if (c && c.url) cites.push({ url: c.url, title: c.title || '' });
        }
      }
      // Search-result URLs are citations too — text-block citations are often
      // absent even when searches ran, and the References line needs sources.
      // An error result's content is an OBJECT, success is a LIST — branch.
      if (b.type === 'web_search_tool_result' && Array.isArray(b.content)) {
        for (const item of b.content) {
          if (item && item.url) cites.push({ url: item.url, title: item.title || '' });
        }
      }
    }
    if (r.stop_reason !== 'pause_turn') break;
    convo = [...convo, { role: 'assistant', content: r.content }];
  }

  if (r.stop_reason === 'refusal') {
    throw refusal(`stop_reason refusal${r.stop_details && r.stop_details.category ? `: ${r.stop_details.category}` : ''}`);
  }

  const seen = new Set();
  const citations = cites.filter(c => !seen.has(c.url) && seen.add(c.url));
  return {
    text: textParts.join(''),
    finishReason: toFinishReason(r.stop_reason),
    served: r.model || model,
    usage: {
      // prompt_tokens is the TOTAL prompt (cached portions included), matching
      // Gemini's promptTokenCount semantics — the cost layer rebates from it.
      prompt_tokens: totals.input + totals.cacheRead + totals.cacheWrite,
      cached_tokens: totals.cacheRead,
      cache_write_tokens: totals.cacheWrite,
      // Claude's output_tokens already include thinking — no separate figure
      output_tokens: totals.output,
      thought_tokens: 0,
      tool_prompt_tokens: 0,
      // Billable web searches this turn ($10/1k) — the cost layer prices them
      search_count: totals.searches
    },
    grounding: citations.length ? { citations } : null
  };
}

module.exports = { generate, configured, hasReportHeadings };
