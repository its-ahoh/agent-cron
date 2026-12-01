// The once-a-minute tick: recover runs -> fire due timers into the inbox -> wake agents.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pushEvent, recordAttempt, noticeForEvent, noticeForExpiredTimer, readQa } from './store.js';
import { nextOccurrence } from './schedule.js';

const num = (name, fallback) => Number(process.env[name]) || fallback;
export const settings = () => ({
  maxAttempts: num('AGENT_CRON_MAX_ATTEMPTS', 3),
  checkTimeoutMs: num('AGENT_CRON_CHECK_TIMEOUT_MS', 30_000),
  batchSize: 20,
  checkConcurrency: 4,
  hookTimeoutMs: num('AGENT_CRON_HOOK_TIMEOUT_MS', 30_000),
});

export function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function killGroup(pid) {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
}

// The gate. Exit 0 means "wake the agent"; anything else (or a timeout) means "skip".
export function runCheck(cmd, { cwd, env, timeoutMs = settings().checkTimeoutMs } = {}) {
  return new Promise((resolve) => {
    let output = '';
    let settled = false;
    const finish = (ok, reason) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok, reason, output: output.trim().slice(0, 4000) });
    };
    const child = spawn('/bin/sh', ['-c', cmd], {
      cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'ignore'], detached: true,
    });
    const timer = setTimeout(() => {
      killGroup(child.pid);
      finish(false, 'timeout');
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { if (output.length < 16_000) output += chunk; });
    child.on('error', (err) => finish(false, err.message));
    child.on('close', (code, signal) => finish(code === 0, signal ? `signal ${signal}` : `exit ${code}`));
  });
}

async function processTimer(store, timer, now) {
  const where = { agent: timer.agent, timerId: timer.id, at: now };
  const label = timer.name || `timer ${timer.id}`;

  if (timer.expires_at && now >= timer.expires_at) {
    const { changes } = store.run(`UPDATE timers SET status = 'expired' WHERE id = ? AND status = 'active'`, timer.id);
    store.log('expire', `${label}: expired`, where);
    if (changes && timer.fire_count === 0) noticeForExpiredTimer(store, timer, now);
    return 'expired';
  }

  let context = null;
  if (timer.check_cmd) {
    const check = await runCheck(timer.check_cmd, {
      cwd: timer.agent_cwd || os.homedir(),
      env: { AGENT_CRON_AGENT: timer.agent, AGENT_CRON_TIMER_ID: String(timer.id) },
    });
    if (!check.ok) {
      // A one-off keeps its due time, so it is checked again next minute. A schedule moves on.
      const next = timer.kind === 'once' ? timer.next_due_at : nextOccurrence(timer, now);
      store.run(
        `UPDATE timers SET skip_count = skip_count + 1, last_checked_at = ?, next_due_at = ?
         WHERE id = ? AND status = 'active' AND next_due_at = ?`,
        now, next, timer.id, timer.next_due_at);
      store.log('skip', `${label}: check said no (${check.reason})`, where);
      return 'skipped';
    }
    context = check.output || null;
  }

  return store.tx(() => {
    // Re-read inside the lock: another process may have handled this same occurrence.
    const fresh = store.get('SELECT * FROM timers WHERE id = ?', timer.id);
    if (!fresh || fresh.status !== 'active' || fresh.next_due_at !== timer.next_due_at) return 'stale';

    pushEvent(store, {
      agent: timer.agent, source: 'timer', sourceId: `${timer.id}:${timer.next_due_at}`,
      timerId: timer.id, title: timer.name, prompt: timer.prompt, context, maxAttempts: fresh.max_attempts,
    }, now);

    const fires = fresh.fire_count + 1;
    const finished = timer.kind === 'once' || (fresh.max_fires && fires >= fresh.max_fires);
    store.run(
      `UPDATE timers SET fire_count = ?, last_fired_at = ?, last_checked_at = ?, status = ?, next_due_at = ?
       WHERE id = ?`,
      fires, now, now, finished ? 'done' : 'active',
      finished ? fresh.next_due_at : nextOccurrence(fresh, now), timer.id);
    store.log('fire', `${label}: added to inbox`, where);
    return 'fired';
  });
}

// Step 1+2: find due timers of connected agents, run their checks, write events for the ones that pass.
export async function fireDueTimers(store, now = Date.now()) {
  const due = store.all(
    `SELECT t.*, a.cwd AS agent_cwd FROM timers t JOIN agents a ON a.name = t.agent
     WHERE t.status = 'active' AND a.connected = 1 AND t.next_due_at <= ?
     ORDER BY t.next_due_at, t.id`, now);
  const counts = { fired: 0, skipped: 0, expired: 0, stale: 0 };
  const queue = [...due];
  const worker = async () => {
    for (let t = queue.shift(); t; t = queue.shift()) {
      try {
        counts[await processTimer(store, t, now)]++;
      } catch (err) {
        store.log('error', `timer ${t.id}: ${err.message}`, { agent: t.agent, timerId: t.id, at: now });
      }
    }
  };
  await Promise.all(Array.from({ length: settings().checkConcurrency }, worker));
  return counts;
}

const runFile = (store, runId, ext) => path.join(store.dir, 'runs', `${runId}.${ext}`);

// Close a run and settle its events. Safe to call twice; only the first call does anything.
export function finishRun(store, runId, { status, exitCode = null }, now = Date.now()) {
  return store.tx(() => {
    const run = store.get('SELECT * FROM runs WHERE id = ?', runId);
    if (!run || run.status !== 'running') return false;
    store.run('UPDATE runs SET status = ?, exit_code = ?, ended_at = ? WHERE id = ?', status, exitCode, now, runId);
    // Events the agent did not report on take the result of the run. Write down why, for later reading.
    const reason = {
      done: null,
      failed: `the run exited with code ${exitCode ?? '?'} and the agent did not report on this event`,
      lost: 'the run ended without a result (it crashed or was killed) before this event was reported',
      timeout: 'the run went over its time limit and was stopped before this event was reported',
    }[status];
    const open = store.all(`SELECT * FROM events WHERE run_id = ? AND status = 'running'`, runId);
    for (const e of open) {
      recordAttempt(store, { eventId: e.id, attempt: e.attempts, runId, outcome: status, reason, saidBy: 'run' }, now);
    }
    if (status === 'done') {
      store.run(`UPDATE events SET status = 'done', updated_at = ? WHERE run_id = ? AND status = 'running'`, now, runId);
    } else {
      // Back to the inbox for another try, until the attempts run out.
      store.run(
        `UPDATE events SET status = CASE WHEN attempts - asks >= COALESCE(max_attempts, ?) THEN 'failed' ELSE 'pending' END,
           updated_at = ? WHERE run_id = ? AND status = 'running'`,
        settings().maxAttempts, now, runId);
      for (const e of store.all(`SELECT * FROM events WHERE run_id = ? AND status = 'failed' AND updated_at = ?`, runId, now)) {
        const why = e.max_attempts === 1 ? 'it is marked no-retry' : `${e.attempts - e.asks} attempts used`;
        store.log('gave-up', `event ${e.id} (${e.title || e.source}) will not be retried: ${why}`, { agent: run.agent, timerId: e.timer_id, at: now });
      }
    }
    for (const e of open) noticeForEvent(store, e.id, now); // only those that are now done or failed
    const tail = exitCode == null ? '' : ` (exit ${exitCode})`;
    store.log('run', `run ${runId} ${status}${tail}`, { agent: run.agent, at: now });
    return true;
  });
}

// An agent reports the outcome of one event while its run is still going. That event then keeps
// its own result, whatever happens to the rest of the batch. Unreported events follow the run.
export function reportEvent(store, { id, outcome, runId = null, note = null }, now = Date.now()) {
  return store.tx(() => {
    const e = store.get('SELECT * FROM events WHERE id = ?', id);
    if (!e) return { ok: false, reason: 'not found' };
    if (e.status !== 'running') return { ok: false, reason: `it is ${e.status}, not being worked on` };
    if (runId && e.run_id !== runId) return { ok: false, reason: `it belongs to run ${e.run_id}, not this run` };
    const limit = e.max_attempts ?? settings().maxAttempts;
    const status = outcome === 'done' ? 'done' : e.attempts - e.asks >= limit ? 'failed' : 'pending';
    store.run('UPDATE events SET status = ?, updated_at = ? WHERE id = ?', status, now, id);
    recordAttempt(store, { eventId: id, attempt: e.attempts, runId: e.run_id, outcome: outcome === 'done' ? 'done' : 'failed', reason: note, saidBy: 'agent' }, now);
    noticeForEvent(store, id, now);
    const label = e.title || e.source;
    const tail = note ? `: ${note}` : '';
    const where = { agent: e.agent, timerId: e.timer_id, at: now };
    store.log('event', `event ${id} (${label}) reported ${outcome === 'done' ? 'done' : 'failed'} by run ${e.run_id}${tail}`, where);
    if (status === 'failed') {
      const why = limit === 1 ? 'it is marked no-retry' : `${e.attempts - e.asks} attempts used`;
      store.log('gave-up', `event ${id} (${label}) will not be retried: ${why}`, where);
    }
    return { ok: true, status };
  });
}

const ASK_LIMITS = { question: 2000, options: 10, option: 200 };

// An agent cannot go on without a person's decision. The event is parked: it leaves the queue, keeps
// the question, and wakes nobody until a person answers. Asking is not a failure and uses up no try.
export function askEvent(store, { id, runId = null, question, options = [] }, now = Date.now()) {
  return store.tx(() => {
    const e = store.get('SELECT * FROM events WHERE id = ?', id);
    if (!e) return { ok: false, reason: 'not found' };
    if (e.status !== 'running') return { ok: false, reason: `it is ${e.status}, not being worked on` };
    if (!runId || e.run_id !== runId) return { ok: false, reason: `only the run working on it (run ${e.run_id}) can ask` };
    if (!question?.trim()) return { ok: false, reason: 'no question given' };
    // The question is written by an agent and is handed to hooks through the environment, so keep it small.
    if (question.length > ASK_LIMITS.question) return { ok: false, reason: `the question is too long (limit ${ASK_LIMITS.question} characters)` };
    if (options.length > ASK_LIMITS.options || options.some((o) => !o.trim() || o.length > ASK_LIMITS.option)) {
      return { ok: false, reason: `give at most ${ASK_LIMITS.options} choices, each 1 to ${ASK_LIMITS.option} characters` };
    }
    const qa = [...readQa(e), { question: question.trim(), options, asked_at: now, run_id: runId, answer: null, answered_at: null }];
    store.run(`UPDATE events SET status = 'parked', asks = asks + 1, qa = ?, updated_at = ? WHERE id = ?`, JSON.stringify(qa), now, id);
    recordAttempt(store, { eventId: id, attempt: e.attempts, runId, outcome: 'asked', reason: question.trim(), saidBy: 'agent' }, now);
    noticeForEvent(store, id, now);
    store.log('event', `event ${id} (${e.title || e.source}) parked by run ${runId}, waiting for an answer: ${question.trim()}`,
      { agent: e.agent, timerId: e.timer_id, at: now });
    return { ok: true };
  });
}

// A person answers a parked event. It goes back to the inbox, and the next run is shown the answer.
export function answerEvent(store, { id, answer }, now = Date.now()) {
  return store.tx(() => {
    const e = store.get('SELECT * FROM events WHERE id = ?', id);
    if (!e) return { ok: false, reason: 'not found' };
    if (e.status !== 'parked') return { ok: false, reason: `it is ${e.status}, not waiting for an answer` };
    if (!answer?.trim()) return { ok: false, reason: 'no answer given' };
    const qa = readQa(e);
    Object.assign(qa.at(-1), { answer: answer.trim(), answered_at: now });
    store.run(`UPDATE events SET status = 'pending', qa = ?, updated_at = ? WHERE id = ?`, JSON.stringify(qa), now, id);
    store.log('event', `event ${id} (${e.title || e.source}) answered, back in the inbox`, { agent: e.agent, timerId: e.timer_id, at: now });
    return { ok: true };
  });
}

// Step 0: settle runs whose process ended while nobody was watching, and kill runs that overran.
export function recoverRuns(store, now = Date.now()) {
  const running = store.all(
    `SELECT r.*, a.run_timeout_ms FROM runs r LEFT JOIN agents a ON a.name = r.agent WHERE r.status = 'running'`);
  for (const run of running) {
    let exitCode = null;
    try {
      const text = fs.readFileSync(runFile(store, run.id, 'exit'), 'utf8').trim();
      if (text !== '') exitCode = Number(text);
    } catch { /* no exit file yet */ }

    if (exitCode !== null && !Number.isNaN(exitCode)) {
      finishRun(store, run.id, { status: exitCode === 0 ? 'done' : 'failed', exitCode }, now);
    } else if (!alive(run.pid)) {
      // Give a fresh spawn a moment to record its pid before calling it lost.
      if (run.pid || now - run.started_at > 10_000) finishRun(store, run.id, { status: 'lost' }, now);
    } else if (now - run.started_at > (run.run_timeout_ms ?? 1_800_000)) {
      killGroup(run.pid);
      finishRun(store, run.id, { status: 'timeout' }, now);
    }
  }
}

export function buildPrompt(agent, events, runId, priorActions = []) {
  const lines = [
    `You were woken by agent-cron (agent "${agent.name}", run ${runId}). Nobody is watching this run live.`,
    `${events.length} event${events.length === 1 ? ' is' : 's are'} waiting. Handle each one, then stop.`,
    '',
  ];
  events.forEach((e, i) => {
    lines.push(`## Event ${i + 1}: ${e.title || `${e.source} event`} (id ${e.id}, source ${e.source}, attempt ${e.attempts})`);
    lines.push('', e.prompt.trim(), '');
    if (e.context) lines.push('Output of the check that triggered this:', '```', e.context, '```', '');
    const answered = readQa(e).filter((q) => q.answer != null);
    if (answered.length) {
      lines.push('An earlier run of this event stopped to ask a person. Carry on from their answer; do not ask the same thing again.');
      for (const q of answered) lines.push(`- Asked: ${q.question}`, `  Answered: ${q.answer}`);
      lines.push('');
    }
  });
  if (events.some((e) => e.attempts - (e.asks ?? 0) > 1)) {
    lines.push(
      '## Warning: this is a retry',
      '',
      'An earlier attempt at these events ended badly. It may have already done part of the work.',
      'Before repeating anything that changes the outside world (merge, send, pay, post, delete), check whether it already happened.',
      '');
    if (priorActions.length) {
      lines.push('Actions the earlier attempts recorded:');
      for (const a of priorActions) {
        lines.push(a.status === 'done'
          ? `- ${a.key}: DONE${a.note ? ` (${a.note})` : ''}. Do not repeat it.`
          : `- ${a.key}: STARTED, outcome unknown. Verify in the real system before doing it again.`);
      }
      lines.push('');
    }
  }
  const many = events.length > 1;
  lines.push(
    '---',
    `Report ${many ? 'each event as you finish it' : 'the result when you finish'}, using the event id shown above:`,
    '  `agent-cron event done <id>` when it is handled (also when it turned out nothing needed doing).',
    '  `agent-cron event fail <id> --note "<why>"` when you could not do it. It will be tried again later if tries remain.',
    many
      ? 'Report one event before starting the next. An event you do not report gets the result of the whole run.'
      : 'If you do not report, the event gets the result of the whole run.',
    'Around every action that must not happen twice, use the ledger:',
    '  `agent-cron action begin <key>` first. Exit 0 = go ahead. Exit 10 = already done, skip. Exit 11 = unknown, verify first.',
    '  `agent-cron action done <key>` right after it succeeds.',
    'Only if you cannot go on without a decision from a person: `agent-cron event ask <id> --question "<one clear question>"` (add `--option "<choice>"` for each choice), then stop work on that event. You are woken again with their answer.',
    'If something needs you to come back later: `agent-cron followup --in 2h --prompt "<what to do then, with paths and ids>"` (or `--at 09:00`).',
    'If nothing needs doing, say so in one line and finish.');
  return lines.join('\n');
}

// Ledger entries written by earlier runs that handled any of these events.
function priorActions(store, agent, events) {
  const retried = events.filter((e) => e.attempts - (e.asks ?? 0) > 1).map((e) => e.id);
  if (!retried.length) return [];
  const runIds = store.all(`SELECT id, event_ids FROM runs WHERE agent = ? AND status != 'running'`, agent.name)
    .filter((r) => r.event_ids.split(',').some((id) => retried.includes(Number(id))))
    .map((r) => r.id);
  if (!runIds.length) return [];
  return store.all(
    `SELECT * FROM actions WHERE agent = ? AND run_id IN (${runIds.map(() => '?').join(',')}) ORDER BY started_at`,
    agent.name, ...runIds);
}

function startRun(store, agent, runId, events, now) {
  const promptPath = runFile(store, runId, 'prompt.md');
  const logPath = runFile(store, runId, 'log');
  const exitPath = runFile(store, runId, 'exit');
  fs.writeFileSync(promptPath, buildPrompt(agent, events, runId, priorActions(store, agent, events)));
  fs.rmSync(exitPath, { force: true });

  // The wrapper writes the exit code to a file, so a restarted daemon can still learn the result.
  const script = `( ${agent.command}\n)\ncode=$?\necho "$code" > "$AGENT_CRON_EXIT_FILE"\nexit "$code"`;
  const stdin = fs.openSync(promptPath, 'r');
  const out = fs.openSync(logPath, 'a');
  let child;
  try {
    child = spawn('/bin/sh', ['-c', script], {
      cwd: agent.cwd || os.homedir(),
      env: {
        ...process.env,
        AGENT_CRON_AGENT: agent.name,
        AGENT_CRON_RUN_ID: String(runId),
        AGENT_CRON_EVENT_IDS: events.map((e) => e.id).join(','),
        AGENT_CRON_EXIT_FILE: exitPath,
      },
      stdio: [stdin, out, out],
      detached: true, // own process group: survives a daemon restart, and can be killed as a group
    });
  } finally {
    fs.closeSync(stdin);
    fs.closeSync(out);
  }

  const done = new Promise((resolve) => {
    child.on('error', (err) => {
      fs.appendFileSync(logPath, `agent-cron: could not start agent: ${err.message}\n`);
      finishRun(store, runId, { status: 'failed' });
      resolve();
    });
    child.on('exit', (code) => {
      finishRun(store, runId, code === null ? { status: 'lost' } : { status: code === 0 ? 'done' : 'failed', exitCode: code });
      resolve();
    });
  });
  if (child.pid) store.run('UPDATE runs SET pid = ? WHERE id = ?', child.pid, runId);
  child.unref();
  return { id: runId, agent: agent.name, pid: child.pid, done };
}

// Step 3: for each connected agent with pending events and no active run, start one run with a batch.
export function dispatch(store, now = Date.now()) {
  const agents = store.all(
    `SELECT a.* FROM agents a
     WHERE a.connected = 1
       AND EXISTS (SELECT 1 FROM events e WHERE e.agent = a.name AND e.status = 'pending')
       AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.agent = a.name AND r.status = 'running')`);
  const started = [];
  for (const agent of agents) {
    const claim = store.tx(() => {
      if (store.get(`SELECT 1 FROM runs WHERE agent = ? AND status = 'running'`, agent.name)) return null;
      const events = store.all(
        `SELECT * FROM events WHERE agent = ? AND status = 'pending' ORDER BY id LIMIT ?`,
        agent.name, settings().batchSize);
      if (!events.length) return null;
      const ids = events.map((e) => e.id);
      const { lastInsertRowid: runId } = store.run(
        `INSERT INTO runs (agent, status, event_ids, started_at) VALUES (?, 'running', ?, ?)`,
        agent.name, ids.join(','), now);
      store.run('UPDATE runs SET log_path = ? WHERE id = ?', runFile(store, runId, 'log'), runId);
      store.run(
        `UPDATE events SET status = 'running', attempts = attempts + 1, run_id = ?, updated_at = ?
         WHERE id IN (${ids.map(() => '?').join(',')})`, runId, now, ...ids);
      store.log('run', `run ${runId} started with ${ids.length} event(s)`, { agent: agent.name, at: now });
      return { runId: Number(runId), events: events.map((e) => ({ ...e, attempts: e.attempts + 1 })) };
    });
    if (!claim) continue;
    try {
      started.push(startRun(store, agent, claim.runId, claim.events, now));
    } catch (err) {
      finishRun(store, claim.runId, { status: 'failed' }, now);
      store.log('error', `run ${claim.runId}: ${err.message}`, { agent: agent.name, at: now });
    }
  }
  return started;
}

// Run one hook command. The payload goes in through the environment and stdin only. It is never
// pasted into the command text, because parts of it (titles, failure reasons) were written by an agent.
export function runHook(hook, payload, { timeoutMs = settings().hookTimeoutMs } = {}) {
  return new Promise((resolve) => {
    let output = '';
    let settled = false;
    const finish = (ok, how) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok, how, output: output.trim().slice(0, 500) });
    };
    const str = (v) => (v == null ? '' : String(v));
    const child = spawn('/bin/sh', ['-c', hook.command], {
      cwd: os.homedir(),
      env: {
        ...process.env,
        AGENT_CRON_HOOK: payload.hook,
        AGENT_CRON_SUMMARY: str(payload.summary),
        AGENT_CRON_AGENT: str(payload.agent),
        AGENT_CRON_TITLE: str(payload.title),
        AGENT_CRON_REASON: str(payload.reason),
        AGENT_CRON_EVENT_ID: str(payload.event?.id),
        AGENT_CRON_TIMER_ID: str(payload.timer?.id ?? payload.event?.timer_id),
        AGENT_CRON_TRIES: str(payload.event?.tries),
        AGENT_CRON_QUESTION: str(payload.question),
        AGENT_CRON_RUN_ID: '',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    const timer = setTimeout(() => {
      killGroup(child.pid);
      finish(false, 'timeout');
    }, timeoutMs);
    const collect = (chunk) => { if (output.length < 2000) output += chunk; };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.stdin.on('error', () => {}); // the command may not read its input
    child.stdin.end(JSON.stringify(payload));
    child.on('error', (err) => finish(false, err.message));
    child.on('close', (code, signal) => finish(code === 0, signal ? `signal ${signal}` : `exit ${code}`));
  });
}

// Step 4: hand queued notices to the hooks that asked for them. Each notice is claimed first, so it is
// delivered at most once even if two processes tick at the same moment. A failing hook is only logged.
export async function deliverNotices(store, now = Date.now()) {
  const pending = store.all('SELECT * FROM notices WHERE handled_at IS NULL ORDER BY id LIMIT 50');
  let ran = 0;
  for (const notice of pending) {
    if (!store.run('UPDATE notices SET handled_at = ? WHERE id = ? AND handled_at IS NULL', now, notice.id).changes) continue;
    const hooks = store.all('SELECT * FROM hooks WHERE enabled = 1 AND on_kind = ? ORDER BY id', notice.kind);
    if (!hooks.length) continue;
    const payload = JSON.parse(notice.payload);
    for (const hook of hooks) {
      const r = await runHook(hook, payload);
      ran++;
      const label = hook.name || `hook ${hook.id}`;
      store.log('hook', r.ok ? `${label} ran for ${notice.kind}: ${payload.title}` : `${label} FAILED for ${notice.kind} (${r.how})${r.output ? `: ${r.output}` : ''}`,
        { agent: payload.agent ?? null, at: now });
    }
  }
  store.run('DELETE FROM notices WHERE handled_at IS NOT NULL AND handled_at < ?', now - 7 * 86_400_000);
  return ran;
}

export async function tick(store, { now = Date.now(), wait = false } = {}) {
  recoverRuns(store, now);
  const timers = await fireDueTimers(store, now);
  const started = dispatch(store, now);
  if (wait) await Promise.all(started.map((r) => r.done));
  const hooks = await deliverNotices(store, now);
  store.run('DELETE FROM activity WHERE id <= (SELECT MAX(id) FROM activity) - 5000');
  return { ...timers, runs: started.map((r) => r.id), hooks };
}

// ---- For a program that uses agent-cron as a library and does the work itself. ----

// Hand the waiting events of one agent to the calling program and close them. Use this in place of
// dispatch() when no command should be started: the caller is the worker. Each event is handed out
// once, even when several processes ask at the same moment. A timer event also carries `due_at`,
// the time it was meant to fire, so the caller can tell a late one from a fresh one.
export function takeEvents(store, agent, now = Date.now()) {
  return store.tx(() => {
    const events = store.all(`SELECT * FROM events WHERE agent = ? AND status = 'pending' ORDER BY id LIMIT ?`, agent, settings().batchSize);
    for (const e of events) {
      store.run(`UPDATE events SET status = 'done', attempts = attempts + 1, updated_at = ? WHERE id = ?`, now, e.id);
      recordAttempt(store, { eventId: e.id, attempt: e.attempts + 1, runId: null, outcome: 'done', reason: 'taken by the host program', saidBy: 'run' }, now);
      store.log('event', `event ${e.id} (${e.title || e.source}) taken by the host program`, { agent, timerId: e.timer_id, at: now });
    }
    return events.map((e) => ({
      ...e, status: 'done', attempts: e.attempts + 1,
      due_at: e.source === 'timer' ? Number(e.source_id.split(':')[1]) || null : null,
    }));
  });
}

// Delete finished things older than `before`: done events (failed ones too with `failed`), timers
// that are done, expired or cancelled, runs nothing points at any more, and history. Waiting work
// is never touched. Returns the counts and the ids of the deleted runs, whose files the caller removes.
export function cleanFinished(store, { before = Date.now(), failed = false } = {}) {
  const statuses = failed ? `'done','failed'` : `'done'`;
  return store.tx(() => {
    const events = store.run(`DELETE FROM events WHERE status IN (${statuses}) AND updated_at <= ?`, before).changes;
    const timers = store.run(
      `DELETE FROM timers WHERE status IN ('done','expired','cancelled') AND COALESCE(last_checked_at, created_at) <= ?
         AND NOT EXISTS (SELECT 1 FROM events e WHERE e.timer_id = timers.id)`, before).changes;
    // Keep any run that an event still on record went through, so its log can still be read.
    const runIds = store.all(
      `SELECT id FROM runs WHERE status != 'running' AND COALESCE(ended_at, started_at) <= ?
         AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.run_id = runs.id)
         AND NOT EXISTS (SELECT 1 FROM events e WHERE e.run_id = runs.id)`, before).map((r) => r.id);
    for (const id of runIds) store.run('DELETE FROM runs WHERE id = ?', id);
    const history = store.run('DELETE FROM activity WHERE at <= ?', before).changes;
    return { events, timers, runs: runIds.length, history, runIds };
  });
}
