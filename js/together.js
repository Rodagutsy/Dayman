/* Dayman: group sessions. Planning one, saying what you will focus on, the
   waiting room, the shared timer with check-ins, and the finish. The timetable
   comes from the server (supabase/sessions.sql), and every phone follows it by
   the clock, so nobody has to stay online for the timer to be right. */

import { $, $$, LS, esc, human, mmss, now, pad, toast } from './utils.js';
import { currentUser } from './auth.js';
import { getSession, history } from './state.js';
import { speak, listen, getMuted, setMuted, unlockAudio } from './speech.js';
import { chime, tick as tickSound, breakStart } from './audio.js';
import { askNotify, notify, alertProblem, requestWakeLock, releaseWakeLock } from './platform.js';
import { saveAlerts, alertsActive, registerDevice } from './notify.js';
import { syncNow } from './sync.js';
import { syncLeaderboard } from './leaderboard.js';
import { ask } from './ask.js';
import { words } from './purpose.js';
import { talkLink, openTalk } from './talk.js';
import { call, say, face, faceStack, openGroup, saveStudy } from './groups.js';

var TECH = { pomodoro: 'Pomodoro', '5217': '52/17', deep: 'Deep blocks' };
var ANSWER_MS = 120000;  // time for "I am here"
var LAST_MS = 600000;    // the last block: time to write a sentence
var RING_C = 553;

// Provided by app.js: show(screen), plan()
var _nav = {};
export function setTogetherNav(nav) { _nav = nav; }

// ---------------------------------------------------------------- the running session
/* _s is the server's copy. _off corrects this device's clock to the server's. */
var _s = null, _off = 0, _timer = null, _poll = 0, _phase = '';
function take(data) { _s = data; _off = data.now - now(); return data; }
function serverNow() { return now() + _off; }
function me(s) { return (s || _s).members.filter(function (m) { return m.me; })[0] || null; }
function blockStart(b) { return _s.start + b.s * 1000; }
function blockEnd(b) { return _s.start + b.e * 1000; }
function lastBlock() { return _s.blocks[_s.blocks.length - 1]; }

// What this device must remember if the app is closed: see resumeTogether.
function memo(change) {
  var m = Object.assign(LS.get('together', null) || {}, change);
  LS.set('together', m);
  return m;
}
export function togetherActive() { return !!LS.get('together', null); }

// ---------------------------------------------------------------- times in words
function clock(ms) {
  var d = new Date(ms), h = d.getHours();
  return (h % 12 || 12) + ':' + pad(d.getMinutes()) + (h < 12 ? 'am' : 'pm');
}
function dayWord(ms) {
  var d = new Date(ms), a = new Date(now()), days = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(a.getFullYear(), a.getMonth(), a.getDate())) / 86400000);
  if (days === 0) return d.getHours() >= 18 ? 'Tonight' : 'Today';
  if (days === 1) return 'Tomorrow';
  if (days === -1) return 'Yesterday';
  return d.toLocaleDateString('en-GB', { weekday: 'long' });
}
function local(ms, s) { return ms - (s.now - s.at); } // server time shown on this device's clock

// ---------------------------------------------------------------- the group page
export function readSessions(data) {
  (data.next || []).forEach(function (s) { s.at = now(); });
  return data;
}

/* The next session, with one clear thing to do. */
export function sessionCard(data) {
  var s = (data.next || [])[0], w = words(data.kind);
  if (!s) {
    return '<div class="next1"><h2>' + w.title + '</h2><button class="btn primary" type="button" data-ses="plan">Plan a session</button></div>';
  }
  var t = local(s.start, s), mine = me(s), open = now() >= t - 300000, running = now() >= t;
  var here = s.members.filter(function (m) { return m.arrived && !m.left; }).length;
  var faces = s.members.slice(0, 5).map(function (m) { return { i: m.name.charAt(0).toUpperCase(), s: running && m.arrived && !m.left ? 'focus' : '' }; });
  var html = '<div class="next1"><h2>' + (running ? 'Happening now' : dayWord(t) + ', ' + clock(t)) + '</h2>';
  if (s.members.length) {
    html += '<div class="inrow">' + faceStack(faces, s.members.length) + '<span>' + (running ? here + ' ' + w.now : s.members.length + (s.members.length === 1 ? ' is in' : ' are in')) + '</span></div>';
  }
  if (open) html += '<button class="btn primary" type="button" data-ses="enter">' + (running ? 'Join them' : 'Enter') + '</button>';
  else if (!mine) html += '<button class="btn primary" type="button" data-ses="in">I am in</button>';
  else {
    html += '<button class="btn" type="button" data-ses="in">' + (mine.focus ? 'You are in' : 'Add your focus') + '</button>';
  }
  html += '</div>';
  var more = data.next.slice(1);
  if (more.length) {
    html += '<div class="later"><b>Later</b>' + more.map(function (x) {
      var m = me(x);
      return '<div><span>' + dayWord(local(x.start, x)) + ', ' + clock(local(x.start, x)) + ' · ' + human(x.minutes) + '</span>' +
        '<button class="link sm" type="button" data-ses="in" data-id="' + esc(x.id) + '">' + (m ? 'You are in' : 'I am in') + '</button></div>';
    }).join('') + '</div>';
  }
  return html;
}

export async function sessionAction(act, id, group) {
  var list = group.sessions.next || [], s = id ? list.filter(function (x) { return x.id === id; })[0] : list[0], res;
  if (act === 'plan') openPlan(group);
  else if (act === 'last') openResult(group.sessions.last);
  else if (!s) return;
  else if (act === 'in') openFocus(s, false);
  else if (act === 'enter') { if (me(s) && me(s).focus) enter(s); else openFocus(s, true); }
  else if (act === 'cancel') {
    if (!await ask({ title: 'Cancel this session?', text: 'It will be cancelled for everyone' + (s.repeats ? ' and will stop repeating.' : '.'), yes: 'Cancel session', no: 'Keep it', danger: true })) return;
    res = await call('cancel_session', { p_session: s.id });
    if (res.error) toast(say(res.error));
    openGroup(s.group);
  }
}

// ---------------------------------------------------------------- planning
var _plan = {}, _planGroup = null;
function openPlan(group) {
  _planGroup = group;
  // the next half hour that leaves people time to answer
  var d = new Date(now() + 45 * 60000);
  d.setMinutes(d.getMinutes() < 30 ? 30 : 60, 0, 0);
  _plan = { day: d.getDate() === new Date(now()).getDate() ? 0 : 1, minutes: 120, tech: 'pomodoro', repeats: false };
  $('#sp-time').value = pad(d.getHours()) + ':' + pad(d.getMinutes());
  var third = new Date(now()); third.setDate(third.getDate() + 2);
  $$('#sp-day .time-chip')[2].textContent = third.toLocaleDateString('en-GB', { weekday: 'long' });
  $('#sp-err').classList.add('hidden');
  paintPlan();
  _nav.show('group-plan');
}
function paintPlan() {
  $$('#screen-group-plan .time-chip').forEach(function (c) { c.classList.toggle('is-on', String(_plan[c.dataset.k]) === c.dataset.v); });
  $('#sp-repeat').setAttribute('aria-checked', _plan.repeats ? 'true' : 'false');
}
async function savePlan() {
  var err = $('#sp-err'), p = ($('#sp-time').value || '').split(':'), btn = $('#sp-save');
  err.classList.add('hidden');
  var d = new Date(now());
  d.setDate(d.getDate() + _plan.day); d.setHours(+p[0], +p[1], 0, 0);
  if (p.length < 2 || d.getTime() < now() + 60000) {
    err.textContent = p.length < 2 ? 'Choose a start time.' : 'That time has passed. Choose a later one.';
    err.classList.remove('hidden'); return;
  }
  btn.disabled = true;
  var res = await call('plan_session', { p_group: _planGroup.id, p_in: Math.round(d.getTime() - now()), p_minutes: _plan.minutes, p_tech: _plan.tech, p_repeats: _plan.repeats });
  btn.disabled = false;
  if (res.error) { err.textContent = say(res.error); err.classList.remove('hidden'); return; }
  res.data.at = now();
  openFocus(res.data, false); // whoever plans it is coming
}

// ---------------------------------------------------------------- what will you focus on
var _focusFor = null, _enterNext = false;
function openFocus(s, enterNext) {
  _focusFor = s; _enterNext = enterNext;
  var t = local(s.start, s), mine = me(s);
  $('#sf-title').textContent = enterNext ? 'Join the session' : 'You are in';
  var w = words(s.kind);
  $('#sf-text').placeholder = 'For example, ' + w.example.charAt(0).toLowerCase() + w.example.slice(1);
  $('#sf-q').textContent = w.ask + (dayWord(t) === 'Tonight' ? ' tonight?' : '?');
  $('#sf-text').value = mine ? mine.focus : '';
  $('#sf-save').textContent = enterNext ? 'Continue' : 'Save';
  $('#sf-err').classList.add('hidden');
  $('#sf-out').classList.toggle('hidden', enterNext || !mine);
  _nav.show('group-focus');
}
async function saveFocus() {
  var text = $('#sf-text').value.trim(), err = $('#sf-err'), btn = $('#sf-save'), s = _focusFor;
  err.classList.add('hidden');
  if (!text) { err.textContent = 'Write one line, such as "' + words(s.kind).example + '".'; err.classList.remove('hidden'); return; }
  stopMic();
  btn.disabled = true;
  var res = await call('session_in', { p_session: s.id, p_focus: text });
  btn.disabled = false;
  if (res.error) { err.textContent = say(res.error); err.classList.remove('hidden'); return; }
  if (_enterNext) { enter(s); return; }
  // The reminder needs permission and a registered device. Say what will happen.
  var t = local(s.start, s), early = t - 600000 > now();
  await askNotify();
  var ok = !alertProblem() && await registerDevice();
  toast(early && ok ? 'Reminder set for ' + clock(t - 600000) : 'You are in');
  openGroup(s.group);
}

// ---------------------------------------------------------------- entering and leaving
async function enter(s) {
  unlockAudio();
  var res = await call('session_arrive', { p_session: s.id, p_ready: false });
  if (res.error) { toast(say(res.error)); openGroup(s.group); return; }
  take(res.data);
  memo({ id: s.id, away: [], group: s.group });
  open();
  askNotify().then(plan);
}
function open() {
  _phase = '';
  _nav.show('together');
  requestWakeLock();
  clearInterval(_timer);
  _timer = setInterval(step, 500);
  _poll = now();
  step();
}
function close() { clearInterval(_timer); _timer = null; releaseWakeLock(); stopMic(); }

async function leave() {
  var early = serverNow() < _s.start;
  if (!await ask({ title: early ? 'Leave the waiting room?' : 'Leave the session?', text: early ? 'You can come back before it starts.' : 'You can come back while it is running.', yes: 'Leave', no: 'Stay', danger: true })) return;
  if (document.body.dataset.screen !== 'together') return; // it ended while the question was open
  var s = _s;
  close();
  bank(false, null);
  LS.set('together', null);
  saveAlerts([]); saveStudy([]);
  await call('session_leave', { p_session: s.id });
  openGroup(s.group);
}

async function refresh() {
  var id = _s.id, res = await call('session_page', { p_session: id });
  if (res.error === 'not_member' || res.error === 'no_session') {
    close(); LS.set('together', null); toast('This session was cancelled'); _nav.plan(); return;
  }
  if (!res.error && _s && _s.id === id) { take(res.data); paintPeople(); }
}

// Alerts and group status for the rest of the session.
function plan() {
  if (!_s || !togetherActive()) return;
  var list = [], seg = [], bs = _s.blocks, toLocal = function (t) { return t - _off; };
  if (_s.start > serverNow()) list.push({ at: toLocal(_s.start), title: 'Starting now: ' + _s.group_name, body: me() ? me().focus : '' });
  bs.forEach(function (b, i) {
    var last = i === bs.length - 1;
    list.push({ at: toLocal(blockEnd(b)), title: last ? 'The session is over' : 'Block ' + b.n + ' is over',
      body: last ? words(_s.kind).alert : 'Tap "I am here" within 2 minutes to count it.' });
    if (!last) list.push({ at: toLocal(blockStart(bs[i + 1])), title: 'Break is over', body: 'Block ' + bs[i + 1].n + ' is starting.' });
    seg.push({ f: true, s: toLocal(blockStart(b)), e: toLocal(blockEnd(b)) });
    if (!last) seg.push({ f: false, s: toLocal(blockEnd(b)), e: toLocal(blockStart(bs[i + 1])) });
  });
  saveAlerts(list.filter(function (a) { return a.at > now(); }));
  saveStudy(seg.filter(function (g) { return g.e > now(); }));
}

// ---------------------------------------------------------------- the screen
/* Which moment is it? wait, focus, check (a block to confirm), break or over. */
function moment() {
  var t = serverNow(), bs = _s.blocks, away = (LS.get('together', null) || {}).away || [], mine = me();
  if (t < _s.start) return { k: 'wait', until: _s.start };
  for (var i = 0; i < bs.length; i++) {
    var b = bs[i];
    if (t < blockStart(b)) {
      var p = bs[i - 1], open = t < blockEnd(p) + ANSWER_MS;
      if (open && mine && mine.arrived < blockEnd(p) - 60000 && mine.blocks.indexOf(p.n) < 0 && away.indexOf(p.n) < 0) {
        return { k: 'check', b: p, until: blockEnd(p) + ANSWER_MS };
      }
      return { k: 'break', b: b, until: blockStart(b), from: blockEnd(p) };
    }
    if (t < blockEnd(b)) return { k: 'focus', b: b, until: blockEnd(b), from: blockStart(b) };
  }
  return { k: 'over' };
}

function step() {
  if (!_s) return;
  if (now() - _poll > 10000 && document.visibilityState === 'visible') { _poll = now(); refresh(); }
  var m = moment(), key = m.k + (m.b ? m.b.n : '');
  if (m.k === 'over') { close(); openFinish(); return; }
  if (key !== _phase) { var first = !_phase; _phase = key; paint(m); announce(m, first); }
  var left = Math.max(0, m.until - serverNow());
  var c = $('#tg-count'); if (c) c.textContent = mmss(left);
  var ring = $('#tg-ring'); if (ring) ring.style.strokeDashoffset = RING_C * (1 - left / (m.until - m.from));
  var bar = $('#tg-bar'); if (bar) bar.style.width = Math.round(left / ANSWER_MS * 100) + '%';
}

function announce(m, first) {
  var n = _s.blocks.length;
  if (m.k === 'focus') { if (!first) tickSound(); speak('Block ' + m.b.n + ' of ' + n + '. ' + Math.round((m.until - serverNow()) / 60000) + ' minutes.', { interrupt: true }); }
  else if (m.k === 'check') {
    chime(); speak('Block ' + m.b.n + ' is over. ' + words(_s.kind).still, { interrupt: true });
    if (!first && !alertsActive()) notify('Block ' + m.b.n + ' is over', 'Tap "I am here" within 2 minutes to count it.');
  } else if (m.k === 'break' && !first) breakStart();
}

function paint(m) {
  var body = $('#tg-body'), main = $('#tg-main'), alt = $('#tg-alt'), n = _s.blocks.length, mine = me() || {}, w = words(_s.kind);
  $('#tg-title').textContent = m.k === 'wait' ? _s.group_name : m.k === 'break' ? 'Break' : 'Block ' + m.b.n + ' of ' + n;
  $('#tg-title').classList.toggle('compact', m.k !== 'wait');
  $('#tg-voice').textContent = getMuted() ? 'Voice off' : 'Voice on';
  body.classList.toggle('center', m.k !== 'wait');
  main.classList.add('hidden'); alt.classList.add('hidden');
  if (m.k === 'wait') {
    body.innerHTML = '<div class="cd"><small>Starting in</small><strong id="tg-count"></strong></div><div id="tg-people"></div>';
    main.textContent = 'I am ready';
    main.classList.toggle('hidden', !!mine.ready);
  } else if (m.k === 'check') {
    body.innerHTML = '<h1 class="tg-q">' + w.still + '</h1><div class="auto-track tg-track"><div class="auto-fill" id="tg-bar"></div></div>';
    main.textContent = 'I am here'; alt.textContent = 'I was away';
    main.classList.remove('hidden'); alt.classList.remove('hidden');
  } else {
    body.innerHTML = '<p class="kicker tg-kick">' + (m.k === 'focus' ? 'Focus' : 'Break') + '</p><h1 class="task-name">' +
      (m.k === 'focus' ? esc(mine.focus || _s.group_name) : w.rest) + '</h1><div class="ring-wrap"><svg class="ring" viewBox="0 0 200 200" aria-hidden="true"><circle class="ring-bg" cx="100" cy="100" r="88"/>' +
      '<circle class="ring-fg" id="tg-ring" cx="100" cy="100" r="88"/></svg><div class="count" id="tg-count"></div></div><p class="next">' + nextUp(m) + '</p><div id="tg-people"></div>';
  }
  paintPeople();
}
function nextUp(m) {
  if (m.k === 'break') return 'Next: block ' + m.b.n;
  var next = _s.blocks[m.b.n]; // n counts from 1, so this is the following one
  return next ? 'Next: ' + Math.round((next.s - m.b.e) / 60) + ' minute break' : 'This is the last block';
}

function paintPeople() {
  var box = $('#tg-people');
  if (!box) return;
  var m = moment(), here = _s.members.filter(function (x) { return x.arrived && !x.left; });
  if (m.k === 'wait') {
    box.innerHTML = _s.members.map(function (x) {
      return '<div class="gm' + (x.me ? ' me' : '') + '">' + face(x.name.charAt(0).toUpperCase(), x.ready ? 'focus' : '') + '<span class="gm-name"><b>' + esc(x.name) + (x.me ? ' (you)' : '') + '</b>' +
        '<i>' + esc(x.focus) + '</i></span>' + (x.ready ? '<span class="tag ok">Ready</span>' : '') + '</div>';
    }).join('');
    if (me()) $('#tg-main').classList.toggle('hidden', !!me().ready);
  } else {
    box.innerHTML = '<div class="tog">' + faceStack(here.slice(0, 5).map(function (x) { return { i: x.name.charAt(0).toUpperCase(), s: m.k === 'focus' ? 'focus' : 'break' }; }), here.length) +
      '<span>' + (here.length < 2 ? 'Only you so far' : here.length + ' ' + words(_s.kind).here) + '</span></div>';
  }
}

async function mainButton() {
  var m = moment(), res;
  if (m.k === 'wait') {
    res = await call('session_arrive', { p_session: _s.id, p_ready: true });
    if (res.error) toast(say(res.error)); else { take(res.data); paintPeople(); }
  } else if (m.k === 'check') {
    $('#tg-main').disabled = true;
    res = await call('session_here', { p_session: _s.id, p_block: m.b.n });
    $('#tg-main').disabled = false;
    if (res.error) { toast(say(res.error)); return; } // still time to try again
    if (res.data) { me().blocks.push(m.b.n); toast('Counted'); } else away(m.b.n);
    step(); refresh();
  }
}
function away(n) { var m = LS.get('together', null) || {}; memo({ away: (m.away || []).concat(n) }); }

// ---------------------------------------------------------------- finish
var _result = '';
function openFinish() {
  var mine = me();
  if (!mine || !mine.arrived) { LS.set('together', null); _nav.plan(); return; }
  if (LS.get('together', {}).finish !== true) { chime(); speak('The session is over. Well done.', { interrupt: true }); memo({ finish: true }); }
  _result = '';
  var w = words(_s.kind);
  $('#fn-ask').textContent = w.end;
  $('#fn-focus').textContent = mine.focus || _s.group_name;
  $('#fn-text').value = mine.learned || '';
  $('#fn-err').classList.add('hidden');
  paintResult();
  _nav.show('group-finish');
}
function paintResult() { $$('#fn-result .time-chip').forEach(function (c) { c.classList.toggle('is-on', c.dataset.v === _result); }); }

async function finish(skip) {
  var text = $('#fn-text').value.trim(), err = $('#fn-err'), btn = $('#fn-save');
  err.classList.add('hidden');
  if (!skip && !text) { err.textContent = words(_s.kind).endMissing; err.classList.remove('hidden'); return; }
  stopMic();
  btn.disabled = true;
  var s = _s, res = await call('session_finish', { p_session: s.id, p_result: skip ? null : _result || null, p_learned: skip ? '' : text, p_here: !skip });
  btn.disabled = false;
  if (res.error === 'offline' || res.error === 'unavailable') { err.textContent = say(res.error); err.classList.remove('hidden'); return; }
  if (!res.error) take(res.data);
  bank(_result === 'finished', res.error ? null : me());
  LS.set('together', null);
  saveAlerts([]);
  if (await syncNow()) syncLeaderboard();
  saveStudy([]);
  if (res.error) { toast(say(res.error)); openGroup(s.group); return; }
  openResult(s.id);
}

/* Adds the session to the person's own history. Missed check-ins still count
   for them, but are kept apart ("unconf") so the group does not count them.
   Someone who never answered once was not there: nothing is added. */
function bank(done, mine) {
  mine = mine || me();
  if (!mine || !mine.arrived || !mine.blocks.length) return;
  var old = LS.get('togetherBank', null);
  if (!old || old.id !== _s.id) old = { until: -Infinity, confirmed: 0 };
  var from = Math.max(mine.arrived, _s.start + old.until), t = serverNow(), total = 0, full = 0, longest = 0, plannedMin = 0;
  _s.blocks.forEach(function (b) {
    plannedMin += (b.e - b.s) / 60;
    var min = (Math.min(t, blockEnd(b)) - Math.max(from, blockStart(b))) / 60000;
    if (min <= 0) return;
    total += min; longest = Math.max(longest, min);
    if (min >= (b.e - b.s) / 60 * 0.9) full++;
  });
  total = Math.round(total);
  if (old.id) plannedMin = 0; // already counted with the first stay
  if (total < 1) return;
  var h = history(), d = new Date(_s.start - _off), key = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  var rec = h[key] || { date: key, tasks: [], focus: 0, ext: 0, longest: 0, startHour: d.getHours(), sessions: 0, blocksDone: 0 };
  // Leaving and coming back makes two stays. Each is added on its own.
  var unconf = total - Math.max(0, mine.minutes - old.confirmed);
  LS.set('togetherBank', { id: _s.id, until: t - _s.start, confirmed: mine.minutes });
  var name = mine.focus || 'Session with ' + _s.group_name, same = rec.tasks.filter(function (x) { return x.name.toLowerCase() === name.toLowerCase(); })[0];
  if (same) { same.planned = (same.planned || 0) + plannedMin; same.actual = (same.actual || 0) + total; same.done = !!same.done || done; }
  else rec.tasks.push({ name: name, planned: Math.round(plannedMin), actual: total, ext: 0, done: done });
  rec.focus = (rec.focus || 0) + total;
  rec.unconf = Math.max(0, (rec.unconf || 0) + unconf);
  rec.blocksDone = (rec.blocksDone || 0) + full;
  rec.longest = Math.max(rec.longest || 0, Math.round(longest));
  rec.sessions = (rec.sessions || 0) + (old.id ? 0 : 1);
  h[key] = rec;
  LS.set('history', h);
}

// ---------------------------------------------------------------- what the group covered
var _shown = null;
async function openResult(id) {
  _nav.show('group-result');
  $('#gr-body').innerHTML = '<p class="empty">Loading...</p>';
  var res = await call('session_page', { p_session: id });
  if (document.body.dataset.screen !== 'group-result') return;
  if (res.error) { $('#gr-body').innerHTML = '<p class="empty">' + say(res.error) + '</p>'; return; }
  var s = _shown = res.data; s.at = now();
  $('#gr-title').textContent = dayWord(local(s.start, s));
  paintShown(null);
  var all = await call('group_lessons', { p_group: s.group }); // how many replies each line has
  if (!all.error && _shown === s && document.body.dataset.screen === 'group-result') paintShown(all.data.filter(function (l) { return l.session === s.id; }));
}
function paintShown(talks) {
  var s = _shown;
  $('#gr-body').innerHTML = s.members.slice().sort(function (a, b) { return b.minutes - a.minutes; }).map(function (m) {
      var n = m.blocks.length, tag = !n ? 'Did not come' : m.result === 'finished' ? 'Finished' : m.result === 'still' ? 'Still on it' : '';
      var l = (talks || []).filter(function (x) { return x.about === m.id; })[0], el = l ? 'button' : 'div';
      return '<' + el + ' class="rs' + (l ? ' tk-line" type="button" data-talk="' + esc(l.session + ':' + l.about) : '') + '">' + face(m.name.charAt(0).toUpperCase(), '') + '<div><div class="rt"><b>' + esc(m.name) + (m.me ? ' (you)' : '') + '</b><span class="tag' + (tag === 'Finished' ? ' ok' : '') + '">' + tag + '</span></div><i>' +
        esc(m.focus) + '</i>' + (m.learned ? '<p>' + esc(m.learned) + '</p>' : '') + (l ? talkLink(l, s.kind) : '') + '</div></' + el + '>';
    }).join('');
}

// ---------------------------------------------------------------- after reopening the app
/* Returns true when a session took over the screen. */
export async function resumeTogether() {
  var m = LS.get('together', null);
  if (!m || !currentUser()) return false;
  var res = await call('session_page', { p_session: m.id });
  if (res.error === 'offline' || res.error === 'unavailable') { toast('Your group session continues when you are online'); return false; }
  if (res.error) { LS.set('together', null); return false; }
  take(res.data);
  if (serverNow() > _s.end + 12 * 3600000) { bank(false, null); LS.set('together', null); return false; } // too late to ask
  open(); plan();
  return true;
}

// ---------------------------------------------------------------- dictation for one line
var _rec = null;
export function stopMic() { if (_rec) { try { _rec.stop(); } catch (e) {} _rec = null; } $$('[data-mic]').forEach(function (b) { b.classList.remove('on'); }); }
function mic(btn) {
  if (_rec) { stopMic(); return; }
  var box = $(btn.dataset.mic), base = box.value.trim();
  if (window.speechSynthesis) window.speechSynthesis.cancel();
  _rec = listen({
    continuous: true,
    onPartial: function () {},
    onFinal: function (t) { base = (base ? base + ' ' : '') + t; box.value = base.slice(0, box.maxLength); },
    onState: function (s) {
      if (s === 'listening') btn.classList.add('on');
      else if (s === 'unavailable') toast('Voice is not supported here');
      else { if (s.indexOf('error') === 0) toast('The microphone is not working'); btn.classList.remove('on'); _rec = null; }
    }
  });
}

// ---------------------------------------------------------------- buttons
function back() { stopMic(); openGroup((_focusFor || _planGroup).group || _planGroup.id); }
$('#sp-back').addEventListener('click', function () { openGroup(_planGroup.id); });
$('#sp-save').addEventListener('click', savePlan);
$('#screen-group-plan').addEventListener('click', function (e) {
  var c = e.target.closest('.time-chip');
  if (!c) return;
  _plan[c.dataset.k] = c.dataset.k === 'tech' ? c.dataset.v : +c.dataset.v;
  paintPlan();
});
$('#sp-repeat').addEventListener('click', function () { _plan.repeats = !_plan.repeats; paintPlan(); });
$('#sf-back').addEventListener('click', back);
$('#sf-save').addEventListener('click', saveFocus);
$('#sf-out').addEventListener('click', async function () {
  var s = _focusFor, res = await call('session_out', { p_session: s.id });
  if (res.error) toast(say(res.error));
  openGroup(s.group);
});
$('#tg-leave').addEventListener('click', leave);
$('#tg-main').addEventListener('click', mainButton);
$('#tg-alt').addEventListener('click', function () { var m = moment(); if (m.k === 'check') { away(m.b.n); step(); } });
$('#tg-voice').addEventListener('click', function () {
  setMuted(!getMuted());
  if (getMuted() && window.speechSynthesis) window.speechSynthesis.cancel();
  this.textContent = getMuted() ? 'Voice off' : 'Voice on';
});
$('#fn-result').addEventListener('click', function (e) { var c = e.target.closest('.time-chip'); if (c) { _result = c.dataset.v; paintResult(); } });
$('#fn-save').addEventListener('click', function () { finish(false); });
$('#fn-skip').addEventListener('click', function () { finish(true); });
$('#gr-close').addEventListener('click', function () { if (_shown) openGroup(_shown.group); else _nav.plan(); });
$('#gr-body').addEventListener('click', function (e) { var b = e.target.closest('[data-talk]'), s = _shown; if (b) openTalk(b.dataset.talk, function () { openResult(s.id); }); });
$('#gr-next').addEventListener('click', function () { if (_shown) openPlan({ id: _shown.group }); });
$$('[data-mic]').forEach(function (b) { b.addEventListener('click', function () { mic(b); }); });
document.addEventListener('visibilitychange', function () {
  if (document.visibilityState !== 'visible' || document.body.dataset.screen !== 'together' || !_s) return;
  requestWakeLock(); _poll = now(); refresh(); step();
});
