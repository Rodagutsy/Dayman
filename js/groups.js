/* Dayman: study groups. Lists, invitations, the group page and the weekly card.
   All data goes through functions on the server (supabase/groups.sql). */

import { $, $$, LS, esc, human, now, today, toast } from './utils.js';
import { getClient } from './supabase.js';
import { currentUser } from './auth.js';
import { getSession, history } from './state.js';
import { ask } from './ask.js';
import { words } from './purpose.js';
import { sessionCard, sessionAction, readSessions } from './together.js';
import { talkRow, openLessons } from './talk.js';
import { roundRow, openRounds } from './rounds.js';
import { askNotify } from './platform.js';
import { registerDevice } from './notify.js';

// Provided by app.js: show(screen), signIn(tab), plan()
var _nav = {};
export function setGroupNav(nav) { _nav = nav; }

var SAY = {
  signed_out: 'Sign in to use groups.',
  expired: 'This invitation has expired. Ask your friend for a new link.',
  full: 'This group is full. You can create your own.',
  too_many_groups: 'You can be in 5 groups at most. Leave one first.',
  no_name: 'Give your group a name.',
  not_member: 'You are no longer in this group.',
  not_owner: 'Only the person who runs the group can do that.',
  session_over: 'This session has ended.',
  too_early: 'The waiting room opens 5 minutes before the start.',
  in_the_past: 'That time has passed. Choose a later one.',
  too_far: 'Choose a day within the next week.',
  too_many_sessions: 'Your group already has 5 sessions planned.',
  started: 'This session has already started.',
  no_session: 'This session was cancelled.',
  not_in: 'Say what you will focus on first.',
  no_lesson: 'This was removed.',
  no_text: 'Write something first.',
  no_round: 'This question was deleted.',
  no_question: 'Type your question or add a photo.',
  time_up: 'Time is up.',
  your_question: 'This is your own question.',
  not_yours: 'Only the person who asked can do that.',
  enough_today: 'Your group has dropped enough questions for today.',
  declined: 'The admin did not let you in.',
  they_max: 'They are already in 5 groups.',
  slow_down: 'You have sent a lot of messages. Wait a few minutes.',
  offline: 'You are offline. Try again when you have a connection.'
};

export async function call(fn, args) {
  var sb = getClient();
  if (navigator.onLine === false) return { error: 'offline' };
  if (!sb) return { error: 'unavailable' };
  try {
    var res = await sb.rpc(fn, args || {});
    if (!res.error) return { data: res.data };
    var msg = String(res.error.message || '');
    var known = Object.keys(SAY).filter(function (k) { return msg.indexOf(k) >= 0; })[0];
    return { error: known || 'unavailable' };
  } catch (e) { return { error: 'offline' }; }
}
export function say(code) { return SAY[code] || 'Groups are not available right now. Try again later.'; }

function key(k) { return 'groups:' + (currentUser() || {}).id + ':' + k; }
function hoursOf(min) { return human(min || 0); }

// ---------------------------------------------------------------- avatars
/* Up to five faces, each covering a third of the one before it, then "+3". */
export function faceStack(faces, total) {
  var more = total - faces.length;
  return '<div class="faces" aria-hidden="true">' + faces.map(function (f) { return face(f.i, f.s); }).join('') +
    (more > 0 ? '<span class="face more">+' + more + '</span>' : '') + '</div>';
}
export function face(letter, state) {
  return '<span class="face ' + (state === 'focus' || state === 'break' ? state : '') + '">' + esc(letter) + '</span>';
}
function people(n) { return n + (n === 1 ? ' member' : ' members'); }

// ---------------------------------------------------------------- 1. list
export async function openGroups() {
  _nav.show('groups');
  var box = $('#groups-list');
  if (!currentUser()) { box.innerHTML = intro(); return; }
  var saved = LS.get(key('list'), null);
  if (saved) paintList(saved.g, null); else box.innerHTML = '<p class="empty">Loading your groups...</p>';
  var res = await call('my_groups');
  if (res.error) {
    if (saved) paintList(saved.g, saved.at); else box.innerHTML = '<p class="empty">' + say(res.error) + '</p>';
    return;
  }
  var list = res.data || [];
  LS.set(key('list'), { at: now(), g: list });
  paintList(list, null);
}

function intro() {
  return '<div class="g-intro"><div class="g-big">' + PEOPLE + '</div><h2>Focus with your friends</h2></div>';
}

function paintList(list, staleAt) {
  var box = $('#groups-list');
  if (!list.length) { box.innerHTML = intro(); return; }
  box.innerHTML = stale(staleAt) + list.map(function (g) {
    return '<button class="gcard" type="button" data-group="' + esc(g.id) + '"><span class="gh"><b>' + esc(g.name) + '</b>' +
      (g.focusing ? '<span class="g-live">' + g.focusing + ' focusing now</span>' : '') + '</span>' +
      '<span class="g-sub">' + people(g.members) + '</span>' + faceStack(g.faces || [], g.members) + '</button>';
  }).join('');
}
function stale(at) {
  if (!at) return '';
  var d = new Date(at);
  return '<p class="g-stale">You are offline. This list is from ' + d.toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' }) + '.</p>';
}

// ---------------------------------------------------------------- 2. create and edit
var _goal = 10, _editing = null;
function openForm(group) {
  // Changing it needs the sessions tables; without them there is nothing to change
  _kind = group ? (group.sessions && group.sessions.kind) || '' : '';
  $('#g-goal-box').classList.toggle('hidden', !group); // a new group starts at 10 hours
  $('#g-kind-box').classList.toggle('hidden', !!group && !_kind);
  _editing = group || null;
  _goal = group ? group.goal : 10;
  $('#g-form-title').textContent = group ? 'Edit group' : 'New group';
  $('#g-save').textContent = group ? 'Save' : 'Create group';
  $('#g-name').value = group ? group.name : '';
  $('#g-err').classList.add('hidden');
  $('#g-approve-box').classList.toggle('hidden', !(group && group.gate));
  $('#g-approve').setAttribute('aria-checked', group && group.gate && group.gate.approve ? 'true' : 'false');
  paintGoal();
  _nav.show('group-new');
}
var _kind = '';
function paintGoal() {
  $$('#g-kinds .time-chip').forEach(function (c) { c.classList.toggle('is-on', c.dataset.kind === _kind); });
  $('#g-name').placeholder = words(_kind || 'study').name;
  $$('#g-goals .time-chip').forEach(function (c) { c.classList.toggle('is-on', +c.dataset.h === _goal); });
}
async function saveForm() {
  var name = $('#g-name').value.trim(), err = $('#g-err'), btn = $('#g-save');
  err.classList.add('hidden');
  if (!_editing && !_kind) { err.textContent = 'Choose what this group is for.'; err.classList.remove('hidden'); return; }
  if (!name) { err.textContent = SAY.no_name; err.classList.remove('hidden'); return; }
  btn.disabled = true;
  var res = _editing ? await call('edit_group', { p_group: _editing.id, p_name: name, p_goal: _goal })
    : await call('create_group', { p_name: name, p_goal: _goal });
  if (!res.error && _kind !== (_editing ? _editing.sessions && _editing.sessions.kind || '' : 'study')) {
    var set = await call('set_group_kind', { p_group: _editing ? _editing.id : res.data.id, p_kind: _kind });
    if (set.error === 'offline') toast('The group type was not saved. You can set it under More, Edit group.');
  }
  var sw = $('#g-approve').getAttribute('aria-checked') === 'true';
  if (!res.error && _editing && _editing.gate && _editing.gate.approve !== sw) res = await call('set_group_gate', { p_group: _editing.id, p_on: sw });
  btn.disabled = false;
  if (res.error) { err.textContent = say(res.error); err.classList.remove('hidden'); return; }
  if (!_editing) res.data.kind = _kind;
  if (_editing) { openGroup(_editing.id); return; }
  joined();
  _nav.show('group-invite');
  paintInvite(res.data);
}

// ---------------------------------------------------------------- 3. invite
var _invite = null;
function linkFor(code) { return location.origin + location.pathname.replace(/index\.html$/, '') + '?join=' + code; }
function inviteText() {
  return words(_invite.kind || (_invite.sessions || {}).kind).invite(_invite.name);
}
function paintInvite(group) {
  _invite = group;
  $('#gi-title').textContent = group.name;
  $('#gi-text').textContent = inviteText();
  $('#gi-link').textContent = linkFor(group.code);
  $('#gi-new').classList.toggle('hidden', !group.owner);
}
function shareWhatsApp() {
  window.open('https://wa.me/?text=' + encodeURIComponent(inviteText() + '\n' + linkFor(_invite.code)), '_blank', 'noopener');
}
async function copyLink() {
  try { await navigator.clipboard.writeText(linkFor(_invite.code)); toast('Link copied'); }
  catch (e) { toast('Press and hold the link to copy it'); }
}

// ---------------------------------------------------------------- 4. joining
/* The invitation is kept on the device until it is used or declined, so it
   survives signing up, confirming an email and reopening the app. */
export function readInvite() {
  var m = /[?&]join=([A-Za-z0-9]{6,12})(?:&|$)/.exec(location.search);
  if (!m) return;
  LS.set('invite', m[1].toUpperCase());
  try { 
    var rest = location.search.replace(/^\?/, '').split('&').filter(function (p) { return p && p.indexOf('join=') !== 0; }).join('&');
    window.history.replaceState(null, '', location.pathname + (rest ? '?' + rest : ''));
  } catch (e) {}
}
export function hasInvite() { return !!LS.get('invite', null); }

export async function openInvite() {
  var code = LS.get('invite', null), body = $('#gj-body'), join = $('#gj-join'), login = $('#gj-login');
  _nav.show('group-join');
  body.innerHTML = '<p class="empty">Opening your invitation...</p>';
  join.classList.add('hidden'); login.classList.add('hidden'); $('#gj-skip').textContent = 'Not now';
  var res = await call('group_preview', { p_code: code });
  if (res.error || !res.data) {
    body.innerHTML = '<h1></h1>';
    $('h1', body).textContent = say(res.error || 'expired');
    if (!res.error) LS.set('invite', null);
    return;
  }
  var g = res.data;
  body.innerHTML = faceStack(g.faces || [], g.members) + '<h1>You are invited to ' + esc(g.name) + '</h1>' +
    '<p class="g-lead">' + (g.members === 1 ? (g.focusing ? 'One person is focusing right now and waiting for you.' : 'One person is waiting for you.')
      : g.members + ' people are in this group.') +
    (g.members > 1 && g.focusing ? ' ' + g.focusing + (g.focusing === 1 ? ' is' : ' are') + ' focusing right now.' : '') + '</p>' +
    '<p class="g-info">They will see when you focus, not your tasks.</p>';
  join.classList.remove('hidden');
  login.classList.toggle('hidden', !!currentUser());
}
async function acceptInvite() {
  if (!currentUser()) { _nav.signIn('signup'); return; }
  var btn = $('#gj-join');
  btn.disabled = true;
  var res = await call('join_group', { p_code: LS.get('invite', '') });
  btn.disabled = false;
  if (res.error) {
    toast(say(res.error));
    if (['expired', 'full', 'too_many_groups', 'declined'].indexOf(res.error) >= 0) { LS.set('invite', null); openGroups(); }
    return;
  }
  LS.set('invite', null);
  if (res.data.pending) { // the person who runs the group decides
    $('#gj-body').innerHTML = '<div class="g-big">' + PEOPLE + '</div><h1>Waiting for ' + esc(res.data.name) + '</h1><p class="g-lead">You will get an alert when they let you in.</p>';
    $('#gj-join').classList.add('hidden'); $('#gj-login').classList.add('hidden');
    $('#gj-skip').textContent = 'Done';
    askNotify().then(registerDevice);
    return;
  }
  joined();
  toast('You joined ' + res.data.name);
  openGroup(res.data.id);
}
// After signing in from an invitation there is nothing left to decide.
export function continueInvite() { _nav.show('group-join'); return acceptInvite(); }
function joined() { LS.set(key('active'), true); _lastStudy = ''; saveStudy(_segments); }

// ---------------------------------------------------------------- 5. group page
var _group = null, _timer = null, _options = false;
export async function openGroup(id) {
  _options = false;
  if (!_group || _group.id !== id) _group = LS.get(key('page:' + id), null);
  _nav.show('group');
  if (_group) paintGroup(null);
  else { $('#gp-title').textContent = 'Group'; $('#gp-body').innerHTML = '<p class="empty">Loading...</p>'; }
  await refreshGroup(id);
  clearInterval(_timer);
  _timer = setInterval(function () {
    if (document.body.dataset.screen !== 'group') { clearInterval(_timer); return; }
    if (document.visibilityState === 'visible') refreshGroup(id);
  }, 20000);
}
async function refreshGroup(id) {
  var both = await Promise.all([call('group_page', { p_group: id }), call('group_sessions', { p_group: id }), call('group_lessons', { p_group: id }), call('group_rounds', { p_group: id })]), res = both[0];
  if (document.body.dataset.screen !== 'group') return;
  if (res.error === 'not_member') { toast(say(res.error)); LS.set(key('page:' + id), null); openGroups(); return; }
  if (res.error) {
    if (_group) paintGroup(_group.at); else $('#gp-body').innerHTML = '<p class="empty">' + say(res.error) + '</p>';
    return;
  }
  _group = res.data; _group.at = now();
  _group.sessions = both[1].error ? null : readSessions(both[1].data); // null: sessions are not set up
  _group.lessons = both[2].error ? null : both[2].data;
  _group.rounds = both[3].error ? null : both[3].data;
  if (_group.owner) { // who is waiting, and the approval switch
    var gate = await call('group_gate', { p_group: id });
    if (document.body.dataset.screen !== 'group' || _group.id !== id) return;
    _group.gate = gate.error ? null : gate.data;
  }
  LS.set(key('page:' + id), _group);
  if (!LS.get(key('active'), false)) joined(); // joined on another phone
  paintGroup(null);
}
function status(m) {
  if (m.state === 'focus') return 'Focusing, ' + Math.max(1, Math.round(m.secs / 60)) + 'm left';
  return m.state === 'break' ? 'On a break' : '';
}
function paintGroup(staleAt) {
  var g = _group, ms = g.members, total = ms.reduce(function (a, m) { return a + m.minutes; }, 0);
  var goal = g.goal * 60 * ms.length;
  $('#gp-title').textContent = g.name;
  var ses = staleAt ? null : g.sessions;
  var start = $('#gp-start');
  start.parentNode.classList.toggle('hidden', !!ses); // the card has the one button this page needs
  var html = stale(staleAt) + (staleAt ? '' : waiting(g)) + (ses ? sessionCard(ses) + roundRow(g) + talkRow(g.lessons, ses.kind) : '') + '<div class="g-goal"><div class="budget-line"><span>This week, together</span><span>' +
    hoursOf(total) + ' of ' + (goal / 60) + 'h</span></div><div class="track"><div class="fill" style="width:' +
    Math.min(100, Math.round(total / goal * 100)) + '%"></div></div></div>';
  html += ms.map(function (m) {
    // offline: nobody can be shown as focusing right now
    var state = staleAt ? 'idle' : m.state;
    return '<div class="gm' + (m.me ? ' me' : '') + '"><span class="gm-place">' + (m.minutes ? m.place : '') + '</span>' +
      face(m.name.charAt(0).toUpperCase(), state) + '<span class="gm-name"><b>' + esc(m.name) + (m.me ? ' (you)' : '') + '</b>' +
      '<i class="' + state + '">' + (staleAt && m.state !== 'idle' ? '' : status(m)) + '</i></span>' +
      (_options && g.owner && !m.me ? '<button class="link sm danger" type="button" data-remove="' + esc(m.id) + '">Remove</button>'
        : '<span class="gm-hours">' + hoursOf(m.minutes) + '</span>') + '</div>';
  }).join('');
  if (ms.length < 2) html += '<button class="btn g-alone" type="button" data-act="invite">Invite friends</button>';
  html += '<button class="link wide" type="button" data-act="options" aria-expanded="' + _options + '">' + (_options ? 'Close' : 'More') + '</button>';
  if (_options) {
    html += '<div class="tmenu g-options">' + (ses && (ses.next || []).length ? '<button type="button" data-ses="plan">Plan another session</button>' : '') +
      (ses && ses.last && !(g.lessons || []).length ? '<button type="button" data-ses="last">Last session</button>' : '') +
      (g.last_week ? '<button type="button" data-act="week">Last week</button>' : '') + (g.owner ? '<button type="button" data-act="edit">Edit group</button>' : '') +
      (ses && (ses.next || []).length && ses.next[0].can_cancel ? '<button type="button" data-ses="cancel">Cancel next session</button>' : '') +
      '<button type="button" class="del" data-act="leave">Leave group</button></div>';
  }
  $('#gp-body').innerHTML = html;
}
function waiting(g) {
  return ((g.gate || {}).waiting || []).map(function (w) {
    return '<div class="g-ask">' + face(w.name.charAt(0).toUpperCase(), '') + '<p><b>' + esc(w.name) + '</b> wants to join' + (w.removed ? ' again' : '') + '</p>' +
      '<button class="link" type="button" data-no="' + esc(w.id) + '">No</button><button class="btn primary" type="button" data-yes="' + esc(w.id) + '">Accept</button></div>';
  }).join('');
}
async function answer(id, ok) {
  var g = _group, w = g.gate.waiting.filter(function (x) { return x.id === id; })[0];
  if (!w || !ok && !await ask({ title: 'Say no to ' + w.name + '?', text: 'They can ask again after a week.', yes: 'Say no', no: 'Go back', danger: true })) return;
  var res = await call('answer_request', { p_group: g.id, p_user: id, p_ok: ok });
  toast(res.error ? say(res.error) : ok ? w.name + ' is in' : 'Done');
  refreshGroup(g.id);
}
async function groupAction(act) {
  var g = _group, res;
  if (act === 'invite') { _nav.show('group-invite'); paintInvite(g); }
  else if (act === 'week') openWeek(g.id);
  else if (act === 'lessons') openLessons(g);
  else if (act === 'rounds') openRounds(g);
  else if (act === 'options') { _options = !_options; paintGroup(null); }
  else if (act === 'edit') openForm(g);
  else if (act === 'code') {
    if (!await ask({ title: 'Get a new link?', text: 'The old link will stop working.', yes: 'Get a new link', no: 'Keep the old one' })) return;
    res = await call('new_group_code', { p_group: g.id });
    if (res.error) { toast(say(res.error)); return; }
    g.code = res.data; _nav.show('group-invite'); paintInvite(g); toast('This is the new link');
  } else if (act === 'leave') {
    if (!await ask({ title: 'Leave ' + g.name + '?', text: 'You will need the link to join again.', yes: 'Leave group', no: 'Stay', danger: true })) return;
    res = await call('leave_group', { p_group: g.id });
    if (res.error) { toast(say(res.error)); return; }
    LS.set(key('page:' + g.id), null); _group = null;
    toast('You left the group');
    openGroups();
  }
}
async function removeMember(id) {
  var m = _group.members.filter(function (x) { return x.id === id; })[0];
  if (!m || !await ask({ title: 'Remove ' + m.name + '?', text: _group.gate ? 'They cannot come back unless you let them in.' : 'They can join again if they still have the link.', yes: 'Remove', no: 'Keep them', danger: true })) return;
  var res = await call('remove_member', { p_group: _group.id, p_user: id });
  if (res.error) toast(say(res.error));
  refreshGroup(_group.id);
}

// ---------------------------------------------------------------- 6. weekly card
var _card = null;
async function openWeek(id) {
  _nav.show('group-week');
  _card = null;
  $('#gw-share').disabled = true;
  $('#gw-body').innerHTML = '<p class="empty">Preparing your card...</p>';
  var res = await call('group_last_week', { p_group: id });
  if (res.error) { $('#gw-body').innerHTML = '<p class="empty">' + say(res.error) + '</p>'; return; }
  var canvas = await drawCard(res.data);
  $('#gw-body').innerHTML = '';
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', 'Last week in ' + res.data.name + ': ' + hoursOf(res.data.me.minutes) + ' of focus');
  $('#gw-body').appendChild(canvas);
  canvas.toBlob(function (b) { _card = b; $('#gw-share').disabled = !b; }, 'image/png');
}
function dates(a, b) {
  var f = function (iso, o) { var p = iso.split('-'); return new Date(+p[0], +p[1] - 1, +p[2]).toLocaleDateString('en-GB', o); };
  return f(a, a.slice(0, 7) === b.slice(0, 7) ? { day: 'numeric' } : { day: 'numeric', month: 'long' }) + ' to ' + f(b, { day: 'numeric', month: 'long' });
}
async function drawCard(d) {
  var W = 1080, H = 1350, c = document.createElement('canvas'), x = c.getContext('2d');
  c.width = W; c.height = H; c.className = 'g-canvas';
  var css = getComputedStyle(document.documentElement), family = getComputedStyle(document.body).fontFamily;
  try { await document.fonts.load('800 40px ' + family); } catch (e) {}
  var font = function (size, weight) { x.font = (weight || 800) + ' ' + size + 'px ' + family; };
  function text(s, X, Y, max) { // shortens long names instead of squeezing them
    s = String(s);
    if (max && x.measureText(s).width > max) { while (s && x.measureText(s + '...').width > max) s = s.slice(0, -1); s += '...'; }
    x.fillText(s, X, Y);
  }
  x.fillStyle = css.getPropertyValue('--accent-fill').trim(); x.fillRect(0, 0, W, H);
  x.fillStyle = '#fff'; x.textBaseline = 'alphabetic';
  font(46); text(d.name, 84, 140, W - 168);
  font(36, 700); text(dates(d.start, d.end), 84, 196);
  font(190); x.fillText(hoursOf(d.me.minutes), 76, 430);
  font(58); x.fillText('of focus last week', 84, 510);
  var y = 600;
  (d.top || []).forEach(function (t) {
    x.fillStyle = 'rgba(255,255,255,.95)'; x.beginPath();
    if (x.roundRect) x.roundRect(84, y, W - 168, 122, 30); else x.rect(84, y, W - 168, 122);
    x.fill();
    if (t.me) { x.strokeStyle = '#1E4A00'; x.lineWidth = 9; x.stroke(); }
    x.fillStyle = '#6A6A6A'; font(44); x.fillText(t.place, 124, y + 77);
    x.fillStyle = '#3C3C3C'; font(46);
    var h = hoursOf(t.minutes), w = x.measureText(h).width;
    text(t.name, 190, y + 77, W - 168 - 190 - w);
    x.fillText(h, W - 124 - w, y + 77);
    y += 146;
  });
  x.fillStyle = '#fff'; font(64); x.fillText('Dayman', 84, H - 140);
  font(38, 700); x.fillText('Say your day. ' + words(((_group || {}).sessions || {}).kind).card, 84, H - 82);
  return c;
}
async function shareCard() {
  if (!_card) return;
  var file = new File([_card], 'my-week-on-dayman.png', { type: 'image/png' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file] }); } catch (e) { /* closed the share menu */ }
    return;
  }
  var a = document.createElement('a');
  a.href = URL.createObjectURL(_card); a.download = file.name; a.click();
  setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
  toast('Picture saved. You can post it anywhere.');
}

// ---------------------------------------------------------------- reporting hours
/* Sends the last two weeks as totals per day, with the running session's focus
   added, plus the rest of the plan. Only for people who are in a group. */
var _segments = [], _lastStudy = '';
export async function saveStudy(segments) {
  _segments = segments || [];
  if (!currentUser() || !LS.get(key('active'), false)) return;
  var h = history(), s = getSession(), day = {};
  Object.keys(h).sort().slice(-14).forEach(function (d) { day[d] = Math.max(0, Math.round((h[d].focus || 0) - (h[d].unconf || 0))); });
  if (!(today() in day)) day[today()] = 0;
  if (s && !s.finished) day[s.date] = (day[s.date] || 0) + Math.round((s.focusMs || 0) / 60000);
  var body = {
    p_days: Object.keys(day).map(function (d) { return { d: d, m: day[d] }; }),
    p_plan: _segments.map(function (g) { return { f: g.f, s: Math.round(g.s - now()), e: Math.round(g.e - now()) }; })
  };
  var mark = currentUser().id + JSON.stringify([body.p_days, _segments]);
  if (mark === _lastStudy) return;
  var res = await call('save_study', body);
  if (!res.error) _lastStudy = mark;
}
// On another phone the account may already be in groups: find out once.
export async function checkGroups() {
  if (!currentUser() || LS.get(key('active'), false)) return;
  var res = await call('my_groups');
  if (!res.error && res.data && res.data.length) joined();
}

var PEOPLE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c0-3.6 2.9-6 6.5-6s6.5 2.4 6.5 6"/><path d="M16 4.8a3.5 3.5 0 0 1 0 6.4M18 14.4c2.2.8 3.5 2.8 3.5 5.6"/></svg>';

// ---------------------------------------------------------------- buttons
$('#gi-icon').innerHTML = PEOPLE;
$('#g-create').addEventListener('click', function () { if (currentUser()) openForm(null); else { LS.set('afterSignIn', 'create'); _nav.signIn('signup'); } });
$('#groups-list').addEventListener('click', function (e) { var b = e.target.closest('[data-group]'); if (b) openGroup(b.dataset.group); });
$('#g-goals').addEventListener('click', function (e) { var b = e.target.closest('[data-h]'); if (b) { _goal = +b.dataset.h; paintGoal(); } });
$('#g-kinds').addEventListener('click', function (e) { var b = e.target.closest('[data-kind]'); if (b) { _kind = b.dataset.kind; $('#g-err').classList.add('hidden'); paintGoal(); } });
$('#g-save').addEventListener('click', saveForm);
$('#g-name').addEventListener('keydown', function (e) { if (e.key === 'Enter') saveForm(); });
$('#g-form-back').addEventListener('click', function () { if (_editing) openGroup(_editing.id); else openGroups(); });
$('#gi-done').addEventListener('click', function () { openGroup(_invite.id); });
$('#gi-share').addEventListener('click', shareWhatsApp);
$('#gi-copy').addEventListener('click', copyLink);
$('#gi-new').addEventListener('click', function () { groupAction('code'); });
$('#g-approve').addEventListener('click', function () { this.setAttribute('aria-checked', this.getAttribute('aria-checked') === 'true' ? 'false' : 'true'); });
$('#gj-join').addEventListener('click', acceptInvite);
$('#gj-login').addEventListener('click', function () { _nav.signIn('login'); });
$('#gj-skip').addEventListener('click', function () { LS.set('invite', null); _nav.plan(); });
$('#gp-back').addEventListener('click', openGroups);
$('#gp-invite').addEventListener('click', function () { if (_group) groupAction('invite'); });
$('#gp-start').addEventListener('click', function () { if (_group && _group.sessions) sessionAction('plan', null, _group); else _nav.plan(); });
$('#gp-body').addEventListener('click', function (e) {
  var y = e.target.closest('[data-yes]'), n = e.target.closest('[data-no]');
  if (y || n) { answer((y || n).dataset[y ? 'yes' : 'no'], !!y); return; }
  var r = e.target.closest('[data-remove]'), a = e.target.closest('[data-act]'), s = e.target.closest('[data-ses]');
  if (s) { sessionAction(s.dataset.ses, s.dataset.id, _group); return; }
  if (r) removeMember(r.dataset.remove); else if (a) groupAction(a.dataset.act);
});
$('#gw-close').addEventListener('click', function () { openGroup(_group.id); });
$('#gw-share').addEventListener('click', shareCard);

export function openCreate() { openForm(null); }
