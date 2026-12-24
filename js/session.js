/* Dayman — session engine: timer, blocks, decisions, visibilitychange. */

import { LS, now, today, toast, mmss, human } from './utils.js';
import { plan, getSession, setSession, getDecRec, setDecRec } from './state.js';
import { speak, getMuted } from './speech.js';
import { parseReply } from './parsing.js';
import { askNotify, requestWakeLock, releaseWakeLock, notify, alertProblem } from './platform.js';
import { tick as tickSfx, breakStart, chime } from './audio.js';
import { showScanlines, hideScanlines } from './confetti.js';
import { saveAlerts, alertsActive } from './notify.js';
import { saveStudy } from './groups.js';

// Late-binding to avoid circular imports with screens.js
var _finishDayFn = null;
export function setFinishDayFn(fn) { _finishDayFn = fn; }
var _buildBlocksFn = null;
export function setBuildBlocksFn(fn) { _buildBlocksFn = fn; }
var _showFn = null;
export function setShowFn(fn) { _showFn = fn; }

var tickTimer = null;

export function stopTick() { if (tickTimer) { clearInterval(tickTimer); tickTimer = null; } }
export function startTick(fn) { stopTick(); tickTimer = setInterval(fn, 250); }
export function getTickTimer() { return tickTimer; }

export function saveSession() {
  var session = getSession();
  if (!session || session.finished) return;
  session.seenAt = now(); // last moment the app was known to be open
  LS.set('session', session);
}

export function curBlock() {
  var session = getSession();
  return session && session.blocks[session.idx];
}

export function remaining() {
  var session = getSession();
  if (!session) return 0;
  if (session.paused) return session.pausedRemain;
  return session.endAt - now();
}

var RING_C = 553; // 2 * PI * 88

function paint() {
  var session = getSession();
  var r = remaining(), el = document.querySelector('#countdown');
  el.textContent = mmss(Math.max(0, r));
  el.classList.toggle('low', r <= 120000);
  var ring = document.querySelector('#ring-fg');
  if (ring && session) {
    var b = curBlock();
    var totalMs = b ? b.min * 60000 : 1;
    var pct = Math.max(0, Math.min(1, r / totalMs));
    ring.style.strokeDashoffset = RING_C * (1 - pct);
    ring.classList.toggle('low', r <= 120000);
    var dock = document.querySelector('#session-dock');
    if (dock) dock.classList.toggle('expanded', r <= 180000);
  }
}

export function renderSession() {
  var session = getSession();
  var b = curBlock(); if (!b) return;
  var focusBlocks = session.blocks.filter(function (x) { return x.type === 'focus'; });
  var fIdx = session.blocks.slice(0, session.idx + 1).filter(function (x) { return x.type === 'focus'; }).length;
  document.querySelector('#block-kind').textContent = b.type === 'focus' ? 'Focus' : (b.long ? 'Long break' : 'Break');
  document.querySelector('#cur-task').textContent = b.type === 'focus' ? b.name : 'Break';
  document.querySelector('#block-count').textContent = b.type === 'focus'
    ? 'Focus ' + fIdx + ' of ' + focusBlocks.length
    : 'Break · ' + fIdx + ' of ' + focusBlocks.length + ' done';
  var nxt = session.blocks[session.idx + 1];
  document.querySelector('#next-up').textContent = nxt
    ? 'Next: ' + (nxt.type === 'focus' ? nxt.name : (nxt.long ? 'long break' : 'break')) + ' · ' + nxt.min + 'm'
    : 'Next: recap';
  document.querySelector('#screen-session').classList.toggle('paused', !!session.paused);
  document.querySelector('#btn-pause').textContent = session.paused ? 'Resume' : 'Pause';
  document.querySelector('#btn-mute').textContent = getMuted() ? 'Voice off' : 'Voice on';
  document.querySelector('#btn-mute').setAttribute('aria-pressed', getMuted() ? 'true' : 'false');
  paintAlertNote();
  paint();
}

// Says so when alerts cannot arrive, instead of letting the person find out.
function paintAlertNote() {
  var note = document.querySelector('#alert-note'), problem = alertProblem();
  note.classList.toggle('hidden', problem !== 'off'); // only when one tap can fix it
  note.textContent = 'Turn on alerts';
}
document.querySelector('#alert-note').addEventListener('click', function () {
  if (alertProblem() === 'off') askNotify().then(function () { planAlerts(); paintAlertNote(); });
});

function enterBlock() {
  var session = getSession();
  var b = curBlock();
  if (!b) { _finishDayFn && _finishDayFn({ cancelled: true }); return; }
  session.endAt = now() + b.min * 60000;
  session.paused = false; session.pausedRemain = 0; session.awaiting = false;
  session.spoke = {};
  b.runStart = now(); b.runMs = 0; b.bankedMs = 0;
  hideDecision();
  renderSession();
  if (b.type === 'focus') {
    tickSfx();
    speak(b.name + '. ' + b.min + ' minutes.', { interrupt: true });
  } else {
    breakStart();
    speak(b.long
      ? 'Long break. ' + b.min + ' minutes. Step away from the screen.'
      : 'Break. ' + b.min + ' minutes. Stand up and look away from the screen.', { interrupt: true });
  }
  saveSession();
  planAlerts();
}

// Pause/resume keep the focus clock honest: paused time is never credited.
export function togglePause() {
  var session = getSession();
  if (!session) return;
  var b = curBlock();
  if (session.paused) {
    session.endAt = now() + session.pausedRemain; session.paused = false;
    if (b) b.runStart = now();
  } else {
    session.pausedRemain = Math.max(0, remaining()); session.paused = true;
    if (b && b.runStart) { b.runMs = (b.runMs || 0) + Math.max(0, now() - b.runStart); b.runStart = null; }
  }
  renderSession();
  saveSession();
  planAlerts();
}

export function startSession() {
  var blocks = _buildBlocksFn ? _buildBlocksFn() : [];
  if (!blocks.length) { toast('You need at least one task to start.'); return; }
  var session = {
    date: today(),
    blocks: blocks,
    idx: 0,
    endAt: 0,
    pausedRemain: 0,
    paused: false,
    awaiting: false,
    spoke: {},
    actualMs: {},
    ext: {},
    done: {},
    planned: {},
    names: {},
    blocksDone: 0,
    startedAt: now(),
    startHour: new Date(now()).getHours(),
    longestMs: 0,
    focusMs: 0
  };
  // Record what the timeline really holds. Tasks that did not fit are kept aside
  // so "Plan Again" can offer them, instead of counting as unfinished today.
  var scheduled = {};
  blocks.forEach(function (b) {
    if (b.type === 'focus') scheduled[b.taskId] = (scheduled[b.taskId] || 0) + b.min;
  });
  plan.tasks.forEach(function (t) {
    if (!scheduled[t.id]) return;
    session.planned[t.id] = scheduled[t.id]; session.actualMs[t.id] = 0; session.ext[t.id] = 0; session.names[t.id] = t.name;
  });
  LS.set('postponed', plan.tasks.filter(function (t) { return !scheduled[t.id]; }).map(function (t) { return t.name; }));
  plan.source = null; // the next plan starts fresh from the text box
  setSession(session);
  _showFn && _showFn('session');
  showScanlines();
  askNotify().then(function () { planAlerts(); paintAlertNote(); }); // the alerts need the answer first
  requestWakeLock();
  enterBlock();
  startTick(tick);
  saveSession();
}

// ------------------------------------------------ auto-advance on no response
var AUTO_MS = 30000;

function startAuto() {
  var session = getSession();
  if (!session) return;
  session.autoUntil = now() + AUTO_MS;
  document.querySelector('#dec-auto').classList.remove('hidden');
  paintAuto();
}

export function cancelAuto(reason) {
  var session = getSession();
  if (!session || !session.autoUntil) return;
  session.autoUntil = 0;
  document.querySelector('#dec-auto').classList.add('hidden');
  if (reason) document.querySelector('#dec-auto-text').textContent = reason;
  saveSession();
}

export function autoSecsLeft() {
  var session = getSession();
  if (!session || !session.autoUntil) return null;
  return Math.max(0, Math.ceil((session.autoUntil - now()) / 1000));
}

function paintAuto() {
  var session = getSession();
  if (!session || !session.autoUntil) return;
  var left = Math.max(0, session.autoUntil - now());
  document.querySelector('#dec-auto-fill').style.width = Math.max(0, Math.min(100, left / AUTO_MS * 100)) + '%';
  document.querySelector('#dec-auto-text').textContent = 'Moving on in ' + Math.ceil(left / 1000) + 's';
}

function autoTick() {
  var session = getSession();
  if (!session || !session.autoUntil || !session.awaiting) return;
  paintAuto();
  if (now() >= session.autoUntil) {
    var b = curBlock();
    session.autoUntil = 0;
    document.querySelector('#dec-auto').classList.add('hidden');
    if (session.left) noteAway(session, b);
    if (!document.querySelector('#away').classList.contains('hidden')) showAway(session);
    // No answer never means finished.
    speak(b && !hasMoreBlocks() ? 'Moving on. ' + b.name + ' is recorded as not finished.' : 'Moving on.', { interrupt: true });
    toast('Moving on');
    decide('block', null, true);
  }
}

export function tick() {
  var session = getSession();
  if (!session || session.ended) return;
  if (behind(session)) { returnToPlan(); return; }
  if (session.awaiting) { autoTick(); return; }
  var b = curBlock(); if (!b) return;
  if (now() - (session.seenAt || 0) >= 5000) saveSession();
  if (session.paused) { paint(); return; }
  var r = remaining();
  paint();
  if (b.type === 'focus') {
    if (r <= 600000 && !session.spoke.t10 && b.min > 12) {
      session.spoke.t10 = 1; speak('Ten minutes left on ' + b.name + '.');
    }
    if (r <= 120000 && !session.spoke.t2 && b.min > 3) {
      session.spoke.t2 = 1; speak('Two minutes left on ' + b.name + '.');
    }
  }
  if (r <= 0) blockEnded();
}

export function blockEnded() {
  var session = getSession();
  var b = curBlock();
  creditFocus();
  if (b.type === 'focus') { b.runMs = b.bankedMs; b.runStart = null; } // the clock stops with the block
  chime();
  if (!alertsActive()) notify(b.type === 'focus' ? 'Time\'s up: ' + b.name : 'Break over', b.type === 'focus' ? 'Is it finished?' : 'Back to it.');
  if (b.type === 'focus') {
    session.awaiting = true;
    showDecision();
    speak(document.querySelector('#decision-q').textContent, { interrupt: true });
    startAuto();
    saveSession();
  } else {
    speak('Break\'s over. Back to it.', { interrupt: true });
    advance();
  }
}

/* Banks the focus time actually spent on the current block. Safe to call
   repeatedly: only the delta since the last bank is credited, so extensions
   ("+5 min") and pauses never inflate the recorded time. */
export function creditFocus() {
  var session = getSession();
  var b = curBlock();
  if (!b || b.type !== 'focus') return 0;
  session.actualMs = session.actualMs || {};
  var run = b.runMs || 0;
  if (b.runStart) run += Math.max(0, now() - b.runStart);
  run = Math.min(run, b.min * 60000); // time past the end of the block is not focus
  var delta = Math.max(0, run - (b.bankedMs || 0));
  if (delta > 0) {
    session.actualMs[b.taskId] = (session.actualMs[b.taskId] || 0) + delta;
    session.focusMs = (session.focusMs || 0) + delta;
  }
  if (run > (session.longestMs || 0)) session.longestMs = run;
  b.bankedMs = run;
  return delta;
}

/* Block XP is only earned when the block ran (nearly) its full length. Whether
   the task is finished is a separate question, answered by the user. */
export function markBlockDone() {
  var session = getSession();
  var b = curBlock();
  if (!session || !b || b.type !== 'focus' || b.counted) return;
  if ((b.bankedMs || 0) < (b.plannedMin || b.min) * 60000 * 0.9) return;
  b.counted = true;
  session.blocksDone = (session.blocksDone || 0) + 1;
}

// Does the current task still have blocks later in the plan?
export function hasMoreBlocks() {
  var session = getSession(), b = curBlock();
  return !!b && session.blocks.slice(session.idx + 1).some(function (x) {
    return x.type === 'focus' && x.taskId === b.taskId;
  });
}

/* The user said the whole task is finished: record it and drop its remaining
   blocks. The time saved stays free; other tasks are not stretched. */
function finishTask(b) {
  var session = getSession();
  session.done = session.done || {};
  var counts = (session.actualMs[b.taskId] || 0) >= 60000; // less is a tap, not work
  if (counts) session.done[b.taskId] = true;
  else toast('Under a minute of work, so not counted');
  session.blocks = session.blocks.filter(function (x, i) {
    return i <= session.idx || x.taskId !== b.taskId;
  });
}

export function prune() {
  var session = getSession();
  var b = session.blocks, out = [];
  for (var i = 0; i < b.length; i++) {
    if (i > session.idx && b[i].type === 'break') {
      var prev = out[out.length - 1];
      var moreFocus = b.slice(i + 1).some(function (x) { return x.type === 'focus'; });
      if (!prev || prev.type === 'break' || !moreFocus) continue;
    }
    out.push(b[i]);
  }
  session.blocks = out;
}

export function advance() {
  var session = getSession();
  session.idx++;
  if (session.idx >= session.blocks.length) {
    // Ended while nobody was looking: ask what was finished before the recap.
    if (session.left && session.moved) { session.ended = true; saveSession(); planAlerts(); return; }
    if (_finishDayFn) _finishDayFn();
    return;
  }
  enterBlock();
}

/* Three situations, one card:
   - Done was tapped while the task has blocks left: finished, or just this block?
   - the block ran out and the task has blocks left: carrying on is normal
   - the last block ran out: finished, a bit longer, or leave it unfinished */
function renderDecision() {
  var session = getSession(), b = curBlock();
  var more = hasMoreBlocks();
  var q, main, alt, quiet;
  if (!session.awaiting) {
    q = 'Is ' + b.name + ' finished?';
    main = ['done', 'Yes, finished']; alt = ['block', 'Not yet']; quiet = ['keep', 'Keep working'];
  } else if (more) {
    q = 'Is ' + b.name + ' finished?';
    main = ['block', 'Not yet']; alt = ['done', 'Yes, finished']; quiet = ['5', 'Add 5 minutes'];
  } else {
    q = 'Is ' + b.name + ' finished?';
    main = ['done', 'Yes, finished']; alt = ['block', 'Not yet']; quiet = ['5', 'Add 5 minutes'];
  }
  document.querySelector('#decision-q').textContent = q;
  [['#dec-main', main], ['#dec-alt', alt], ['#dec-quiet', quiet]].forEach(function (x) {
    var el = document.querySelector(x[0]);
    el.dataset.dec = x[1][0]; el.textContent = x[1][1];
  });
  document.querySelector('#dec-quiet').classList.toggle('in-more', session.awaiting);
  document.querySelector('#btn-dec-custom-toggle').classList.toggle('hidden', !session.awaiting);
  return q;
}

var _hideTimer = null; // closing animation of the question card

export function showDecision() {
  clearTimeout(_hideTimer); // it may still be closing from a moment ago
  document.querySelector('#decision').classList.remove('hiding');
  renderDecision();
  document.querySelector('#screen-session').classList.add('asking');
  var d = document.querySelector('#decision'); d.classList.remove('hidden');
  document.querySelector('#session-dock').classList.add('hidden');
  document.querySelector('#dec-live').textContent = '';
  var dc = document.querySelector('#dcustom');
  if (dc) dc.classList.remove('show');
  var toggle = document.querySelector('#btn-dec-custom-toggle');
  if (toggle) toggle.textContent = 'More options';
}

export function hideDecision() {
  var session = getSession();
  if (session) session.autoUntil = 0;
  document.querySelector('#dec-auto').classList.add('hidden');
  var d = document.querySelector('#decision');
  d.classList.add('hiding');
  document.querySelector('#screen-session').classList.remove('asking');
  clearTimeout(_hideTimer);
  _hideTimer = setTimeout(function () { d.classList.add('hidden'); d.classList.remove('hiding'); }, 180);
  document.querySelector('#session-dock').classList.remove('hidden');
  var decRec = getDecRec();
  if (decRec) { try { decRec.stop(); } catch (e) {} setDecRec(null); }
  document.querySelector('#btn-mic-dec').classList.remove('on');
}

export function decide(kind, min, auto) {
  var session = getSession();
  if (!session) return;
  var b = curBlock();
  if (kind === 'keep') {
    hideDecision();
  } else if (kind === 'done' || kind === 'block') {
    hideDecision(); session.awaiting = false;
    creditFocus();
    markBlockDone();
    if (kind === 'done') {
      finishTask(b);
      speak(b.name + ' is finished.', { interrupt: true });
    } else if (!auto) speak('Moving on.', { interrupt: true });
    prune();
    advance();
  } else {
    var add = Math.max(1, Math.min(180, min || 5));
    session.ext[b.taskId] = (session.ext[b.taskId] || 0) + 1;
    b.min += add;
    if (session.awaiting) { session.endAt = now() + add * 60000; b.runStart = now(); }
    else session.endAt += add * 60000;
    session.awaiting = false;
    session.spoke = { t10: 1, t2: add <= 2 ? 1 : 0 };
    hideDecision(); renderSession();
    speak(add + ' more minutes on ' + b.name + '.', { interrupt: true });
  }
  saveSession();
  planAlerts();
}

// A spoken answer. "No" or "not yet" means carry on with the plan when the task
// still has blocks, and five more minutes when this was the last one.
export function decideFromReply(r) {
  if (r.kind === 'done') decide('done');
  else if (r.kind === 'move' || (r.vague && hasMoreBlocks())) decide('block');
  else decide('extend', r.min);
}

export function moreTimeNow() {
  var b = curBlock(); if (!b) return;
  var session = getSession();
  b.min += 5; session.endAt += 5 * 60000;
  if (session.paused) session.pausedRemain += 5 * 60000;
  if (b.type === 'focus') session.ext[b.taskId] = (session.ext[b.taskId] || 0) + 1;
  session.spoke.t2 = 0;
  renderSession();
  speak('Five more minutes added.', { interrupt: true });
  toast('+5 minutes');
  saveSession();
  planAlerts();
}

// ================================================ running while you are away
/* The plan keeps going when the app is hidden, closed or asleep. Everything is
   based on the clock, so on return the missed blocks are played through exactly
   as they would have run: block, 30 seconds for an answer, break, next block. */

// Alerts for the rest of the plan, in the same rhythm.
export function upcomingAlerts(session) {
  if (!session || session.finished || session.ended || session.paused) return [];
  var out = [], blocks = session.blocks, i = session.idx, t;
  function add(at) {
    var b = blocks[i], next = blocks[i + 1];
    out.push({
      at: at,
      title: b.type === 'focus' ? 'Time is up: ' + b.name : 'Break is over',
      body: !next ? 'That was the last block. Open Dayman to finish your day.'
        : next.type === 'break' ? 'Next: ' + next.min + ' minute break.' : 'Next: ' + next.name + ', ' + next.min + ' minutes.'
    });
  }
  function gap() { return blocks[i].type === 'focus' ? AUTO_MS : 0; }
  if (!blocks[i]) return out;
  if (session.awaiting) {
    if (!session.autoUntil) return out; // waiting for an answer
    t = session.autoUntil;
  } else { add(session.endAt); t = session.endAt + gap(); }
  for (i++; i < blocks.length && out.length < 90; i++) {
    t += blocks[i].min * 60000;
    add(t);
    t += gap();
  }
  return out.filter(function (a) { return a.at > now(); });
}

// The rest of the plan as focus and break periods, so a study group can show who
// is focusing even while that person's phone is locked.
export function planSegments(session) {
  if (!session || session.finished || session.ended || session.paused || !session.blocks[session.idx]) return [];
  var out = [], t;
  if (session.awaiting) {
    if (!session.autoUntil) return [];
    t = session.autoUntil;
  } else {
    out.push({ f: curBlock().type === 'focus', s: 0, e: session.endAt });
    t = session.endAt + (curBlock().type === 'focus' ? AUTO_MS : 0);
  }
  for (var i = session.idx + 1; i < session.blocks.length; i++) {
    var b = session.blocks[i], end = t + b.min * 60000;
    out.push({ f: b.type === 'focus', s: t, e: end });
    t = end + (b.type === 'focus' ? AUTO_MS : 0);
  }
  return out;
}

var _alertTimer = null;
export function planAlerts() {
  clearTimeout(_alertTimer);
  _alertTimer = setTimeout(function () {
    if (LS.get('together', null)) return; // a group session has its own alerts
    saveAlerts(upcomingAlerts(getSession()));
    saveStudy(planSegments(getSession())); // for study groups
  }, 400);
}

// The session as it was at a given moment, so the person can go back to it.
function snapshot(session, at) {
  var c = JSON.parse(JSON.stringify(session)), b = c.blocks[c.idx];
  c.leftAt = at;
  c.remainAt = Math.max(0, c.endAt - at);
  if (b && b.type === 'focus' && b.runStart) {
    b.runMs = Math.min((b.runMs || 0) + Math.max(0, at - b.runStart), b.min * 60000);
    b.runStart = null;
  }
  return c;
}

function leavePlan() {
  var session = getSession();
  if (!session || session.finished || session.ended) return;
  if (!session.left) session.left = snapshot(session, now());
  // A question left open would hold up the plan, so start its countdown again.
  if (session.awaiting && !session.autoUntil) { session.autoUntil = now() + AUTO_MS; planAlerts(); }
  saveSession();
}

// A block closed without an answer: remember what to ask about on return.
function noteAway(session, b) {
  session.moved = true;
  session.asks = session.asks || [];
  if (!hasMoreBlocks() && session.asks.indexOf(b.taskId) < 0) session.asks.push(b.taskId);
}

// The app slept through the end of something (a busy hidden tab is not that).
function behind(session) {
  if (session.paused) return false;
  return now() > (session.awaiting ? (session.autoUntil || Infinity) : session.endAt) + 90000;
}

function catchUp(session) {
  while (!session.paused && !session.ended) {
    var b = curBlock(), t;
    if (session.awaiting) {
      if (!session.autoUntil || now() < session.autoUntil) return;
      t = session.autoUntil;
      markBlockDone();
      noteAway(session, b);
    } else {
      if (now() < session.endAt) return;
      t = session.endAt;
      if (b.type === 'focus') {
        creditFocus();
        b.runMs = b.bankedMs; b.runStart = null;
        session.awaiting = true; session.autoUntil = t + AUTO_MS;
        continue;
      }
    }
    session.awaiting = false; session.autoUntil = 0;
    session.idx++;
    b = curBlock();
    if (!b) { session.ended = true; return; }
    session.endAt = t + b.min * 60000;
    session.spoke = {};
    b.runStart = t; b.runMs = 0; b.bankedMs = 0;
  }
}

// Coming back to the app: play through what was missed, then show where it is.
export function returnToPlan() {
  var session = getSession();
  if (!session || session.finished) return;
  if (!session.left) session.left = snapshot(session, session.seenAt || now());
  catchUp(session);
  if (!session.ended) {
    var until = session.autoUntil;
    hideDecision();
    renderSession();
    if (session.awaiting) {
      showDecision();
      session.autoUntil = until;
      if (until) { document.querySelector('#dec-auto').classList.remove('hidden'); paintAuto(); }
    }
  }
  if (session.moved) showAway(session);
  else if (document.visibilityState === 'visible') session.left = null; // nothing was missed
  saveSession();
  planAlerts();
}

function showAway(session) {
  var ran = Math.round(((session.focusMs || 0) - (session.left.focusMs || 0)) / 60000);
  var asks = session.asks || [];
  document.querySelector('#away-text').textContent = human(Math.max(0, ran)) + ' of focus passed.' +
    (asks.length ? ' Tick what you finished.' : '');
  var list = document.querySelector('#away-list');
  var ticked = Array.prototype.map.call(list.querySelectorAll('input:checked'), function (x) { return x.value; });
  list.innerHTML = '';
  asks.forEach(function (id) {
    var row = document.createElement('label'), box = document.createElement('input'), name = document.createElement('span');
    box.type = 'checkbox'; box.value = id; box.checked = ticked.indexOf(id) >= 0; name.textContent = session.names[id];
    row.appendChild(box); row.appendChild(name); list.appendChild(row);
  });
  document.querySelector('#away-save').textContent = asks.length ? 'Save' : 'Continue';
  document.querySelector('#away').classList.remove('hidden');
}

function closeAway(session) {
  document.querySelector('#away').classList.add('hidden');
  session.left = null; session.moved = false; session.asks = [];
}

// Save: the time counts, and the ticked tasks are finished.
document.querySelector('#away-save').addEventListener('click', function () {
  var session = getSession();
  if (!session) return;
  Array.prototype.forEach.call(document.querySelectorAll('#away-list input:checked'), function (box) {
    if ((session.actualMs[box.value] || 0) >= 60000) session.done[box.value] = true;
  });
  closeAway(session);
  if (session.ended) { if (_finishDayFn) _finishDayFn(); return; }
  if (session.awaiting) { startAuto(); planAlerts(); } // a full countdown, now that it can be seen
  saveSession();
});

// Not working: nothing is counted, and the plan continues from where it was left.
document.querySelector('#away-back').addEventListener('click', function () {
  var session = getSession();
  if (!session || !session.left) return;
  var back = session.left, b = back.blocks[back.idx];
  closeAway(session);
  if (back.awaiting) back.autoUntil = 0;
  else if (!back.paused) {
    back.endAt = now() + back.remainAt;
    b.runStart = now();
  }
  setSession(back);
  hideDecision();
  renderSession();
  if (back.awaiting) { showDecision(); startAuto(); }
  saveSession();
  planAlerts();
});

window.addEventListener('pagehide', leavePlan);

document.addEventListener('visibilitychange', function () {
  if (document.visibilityState !== 'visible') { leavePlan(); return; }
  if (!getSession() || document.body.dataset.screen !== 'session') return;
  requestWakeLock();
  returnToPlan();
});
