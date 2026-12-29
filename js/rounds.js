/* Dayman: practice questions. Someone drops a question, everyone answers before
   the time ends, then the answers, the marks and the talk appear together.
   The server side is supabase/rounds.sql, and it keeps the time. */

import { $, $$, LS, esc, mmss, now, toast } from './utils.js';
import { ask } from './ask.js';
import { call, say, face, openGroup } from './groups.js';
import { chime } from './audio.js';
import { askNotify } from './platform.js';
import { registerDevice } from './notify.js';
import { stopMic } from './together.js';

// Provided by app.js: show(screen)
var _nav = {};
export function setRoundNav(nav) { _nav = nav; }
var on = function (s) { return document.body.dataset.screen === s; };

// Groups that prepare for exams or applications. Work groups do not see this.
export function hasRounds(g) { return !!g.rounds && ['study', 'apply'].indexOf((g.sessions || {}).kind) >= 0; }

// ---------------------------------------------------------------- the row on the group page
export function roundRow(g) {
  if (!hasRounds(g)) return '';
  var r = g.rounds.rounds, open = r.filter(function (x) { return !x.done && !x.mine && !x.sent; }).length;
  var mark = r.reduce(function (a, x) { return a + (x.done ? x.to_mark : 0); }, 0);
  return '<button class="tk-row" type="button" data-act="rounds"><b>Practice questions</b><span class="' + (open || mark ? 'new' : '') + '">' +
    (open ? 'Answer now' : mark ? mark + ' to mark' : r.length || '') + '</span></button>';
}

// ---------------------------------------------------------------- the list and the ranking
var _group = null, _tab = 'week', _tick = null, _older = [], _more = null;
export async function openRounds(group) {
  if (_group !== group) { _older = []; _more = null; }
  _group = group;
  _nav.show('group-rounds');
  paintList();
  loadList();
  clearInterval(_tick);
  var n = 0;
  _tick = setInterval(function () {
    if (!on('group-rounds')) { clearInterval(_tick); return; }
    if (document.visibilityState === 'visible' && ++n % 10 === 0) loadList();
    $$('#rl-body [data-ends]').forEach(function (e) { var ms = +e.dataset.ends - now(); if (ms > 0) e.textContent = mmss(ms); });
  }, 1000);
}
async function loadList() {
  var g = _group, res = await call('group_rounds', { p_group: g.id });
  if (res.error || _group !== g || !on('group-rounds')) return;
  if (_more !== null) _older = g.rounds.rounds.concat(_older); // what a new question pushes out stays on the screen
  g.rounds = res.data;
  paintList();
}
async function loadOlder(btn) {
  var g = _group, all = every(), last = all[all.length - 1];
  btn.disabled = true;
  var res = await call('rounds_older', { p_group: g.id, p_round: last.id });
  if (_group !== g) return;
  if (res.error) { btn.disabled = false; toast(say(res.error)); return; }
  _older = _older.concat(res.data.rounds); _more = res.data.more;
  paintList();
}
function every() {
  var top = _group.rounds.rounds, end = top.length ? top[top.length - 1].start : 0, have = {};
  top.forEach(function (r) { have[r.id] = 1; });
  return top.concat(_older.filter(function (r) { if (have[r.id] || r.start > end) return false; have[r.id] = 1; return true; }));
}
// A question this person missed, and has not tried or opened the answer of.
function missed(r) { return r.done && !r.mine && !r.sent && !r.tried && (LS.get('shown', null) || []).indexOf(r.id) < 0; }
function markShown(id) { LS.set('shown', [id].concat((LS.get('shown', null) || []).filter(function (x) { return x !== id; })).slice(0, 300)); }
function paintList() {
  var d = _group.rounds, off = d.now - (d.at || (d.at = now())), rank = d[_tab], html = '';
  if (d.month.length || d.week.length) {
    html += '<div class="rk"><div class="rk-tabs"><button type="button" data-tab="week" aria-pressed="' + (_tab === 'week') + '">This week</button><button type="button" data-tab="month" aria-pressed="' + (_tab === 'month') + '">This month</button></div>' +
      (rank.length ? rank.map(function (p) {
        return '<div class="rk-p' + (p.me ? ' me' : '') + '"><span>' + p.place + '</span>' + face(p.name.charAt(0).toUpperCase(), '') + '<b>' + esc(p.name) + (p.me ? ' (you)' : '') + '</b><i>' + p.ok + ' of ' + p.n + '</i></div>';
      }).join('') : '<p class="empty">Nobody has a point yet.</p>') + '</div>';
  }
  html += every().map(function (r) {
    var end = !r.done ? '<span class="tk-n new" data-ends="' + (r.ends - off) + '">' + mmss(r.ends - off - now()) + '</span>'
      : r.to_mark ? '<span class="tk-n new">' + r.to_mark + ' to mark</span>'
      : r.sent && r.correct !== null ? '<span class="rd-m">' + (r.correct ? '✅' : '❌') + '</span>'
      : missed(r) ? '<span class="tk-n">Try it</span>'
      : '<span class="tk-n dim">' + (r.answered ? r.right + ' of ' + r.answered : '') + '</span>';
    return '<button class="rs tk-line rd-line" type="button" data-round="' + esc(r.id) + '">' + face(r.by.charAt(0).toUpperCase(), '') +
      '<div><b>' + (r.mine ? 'You' : esc(r.by)) + '</b><p>' + (esc(r.body) || 'Photo') + '</p></div>' + end + '</button>';
  }).join('');
  if (_more === null ? d.more : _more) html += '<button class="link wide" type="button" data-older="1">Show older</button>';
  $('#rl-body').classList.toggle('g-mid', !html);
  $('#rl-body').innerHTML = html || '<h1>Drop a question</h1><p class="g-lead">Everyone answers before the time ends.</p>';
}

// ---------------------------------------------------------------- dropping a question
var _photo = '', _mins = 5;
function openNew() {
  _photo = ''; _mins = LS.get('roundMins', 5);
  ['#rn-body', '#rn-answer', '#rn-file'].forEach(function (s) { $(s).value = ''; });
  $('#rn-err').classList.add('hidden');
  paintNew();
  _nav.show('round-new');
}
function paintNew() {
  $('#rn-pic').innerHTML = _photo ? '<img alt="Your photo" src="' + _photo + '">' : '';
  $('#rn-add').textContent = _photo ? 'Remove photo' : 'Add a photo';
  $$('#rn-mins .time-chip').forEach(function (c) { c.classList.toggle('is-on', +c.dataset.m === _mins); });
}
/* Screenshots and camera photos are made small enough for slow networks, while
   the text in them stays readable. */
function shrink(file) {
  return new Promise(function (resolve, reject) {
    var img = new Image(), rd = new FileReader();
    rd.onerror = img.onerror = reject;
    rd.onload = function () { img.src = rd.result; };
    img.onload = function () {
      var side = 1400, q = 0.8, out = '';
      for (var i = 0; i < 8; i++) {
        var k = Math.min(1, side / Math.max(img.width, img.height)), c = document.createElement('canvas'), x = c.getContext('2d');
        c.width = Math.max(1, Math.round(img.width * k)); c.height = Math.max(1, Math.round(img.height * k));
        x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.drawImage(img, 0, 0, c.width, c.height);
        out = c.toDataURL('image/jpeg', q);
        if (out.length < 260000) return resolve(out);
        if (q > 0.55) q -= 0.12; else side *= 0.8;
      }
      if (out.length <= 420000) resolve(out); else reject();
    };
    rd.readAsDataURL(file);
  });
}
async function pick() {
  var f = $('#rn-file').files[0];
  if (!f) return;
  try { _photo = await shrink(f); } catch (e) { toast('That picture did not open. Try another one.'); }
  $('#rn-file').value = '';
  $('#rn-err').classList.add('hidden');
  paintNew();
}
async function drop() {
  var btn = $('#rn-send'), err = $('#rn-err'), g = _group;
  err.classList.add('hidden');
  stopMic();
  if (!_photo && !$('#rn-body').value.trim()) { err.textContent = say('no_question'); err.classList.remove('hidden'); return; }
  btn.disabled = true; btn.textContent = 'Sending...';
  var res = await call('round_new', { p_group: g.id, p_body: $('#rn-body').value, p_photo: _photo || null, p_answer: $('#rn-answer').value, p_minutes: _mins });
  btn.disabled = false; btn.textContent = 'Drop it';
  if (res.error) { err.textContent = say(res.error); err.classList.remove('hidden'); return; }
  LS.set('roundMins', _mins);
  if (_photo) _pics[res.data.id] = _photo;
  _photo = '';
  open(res.data.id, res.data);
}

// ---------------------------------------------------------------- one question
var _r = null, _hid = false, _off = 0, _clock = null, _busy = false, _pics = {}, _ver = 0;
async function open(id, data) {
  _r = null; _hid = false; _ver++;
  clearInterval(_clock);
  $('#rd-title').textContent = ''; $('#rd-del').classList.add('ghost');
  $('#rd-body').innerHTML = '<p class="empty">Loading...</p>';
  $('#rd-text').value = ''; $('#rd-dock').classList.add('hidden');
  _nav.show('group-round');
  if (data) paint(data); else await load(id);
  var n = 0;
  _clock = setInterval(function () {
    if (!on('group-round')) { clearInterval(_clock); return; }
    if (!_r) return;
    n++;
    var left = _r.ends - (now() + _off);
    if (!_r.done) $('#rd-title').textContent = mmss(left);
    if (document.visibilityState === 'visible' && !_busy && (!_r.done && left <= 0 || n % (_r.done ? 12 : 4) === 0)) load(_r.id);
  }, 1000);
}
async function load(id) {
  var v = _ver, res = await call('round_page', { p_round: id });
  if (v !== _ver || !on('group-round')) return;
  if (res.error) {
    if (res.error === 'no_round') { _r = null; clearInterval(_clock); $('#rd-dock').classList.add('hidden'); }
    if (!_r) $('#rd-body').innerHTML = '<p class="empty">' + say(res.error) + '</p>';
    return;
  }
  paint(res.data);
}
async function act(fn, args) {
  if (_busy) return false;
  _busy = true; _ver++;
  var res = await call(fn, args);
  _busy = false;
  if (res.error) { toast(say(res.error)); if (_r) load(_r.id); return false; }
  if (!on('group-round')) return true;
  if (res.data) paint(res.data);
  return true;
}
function paint(r) {
  var old = _r, box = $('#rd-body'), ended = old && !old.done && r.done, was = _hid;
  if (ended) markShown(r.id); // they were here when the time ended
  _hid = missed(r);
  _r = r; _off = r.now - now();
  $('#rd-title').textContent = r.done ? (r.mine ? 'You' : r.by) : mmss(r.ends - r.now);
  $('#rd-title').classList.toggle('run', !r.done);
  $('#rd-del').classList.toggle('ghost', !r.can_delete);
  if (ended) chime();
  dock(r);
  var strip = function (x) { return x && JSON.stringify(Object.assign({}, x, { now: 0 })); };
  if (old && was === _hid && strip(old) === strip(r)) return;
  // the question itself stays in place, so a photo being read does not jump
  if (!old || !$('#rd-q')) box.innerHTML = '<div id="rd-q">' + (r.had_photo ? '<div class="rd-pic" id="rd-pic">' + (r.photo ? '' : '<p class="empty">Photos are removed after 30 days.</p>') + '</div>' : '') +
    (r.body ? '<p class="rd-ask">' + esc(r.body) + '</p>' : '') + '</div><div id="rd-rest"></div>';
  if (!old && r.photo) picture(r.id);
  var html = '', list = r.answers || [], right = list.filter(function (a) { return a.correct; }).length;
  if (!r.done) html += '<p class="rd-count">' + (r.sent ? '<i>You said: <b>' + esc(r.sent) + '</b></i>' : '') + '<span>' + r.answered + ' of ' + r.people + ' answered</span></p>';
  else if (_hid) { $('#rd-rest').innerHTML = '<h2 class="rd-res">Try it first</h2><button class="link rd-show" type="button" data-show="1">Show the answer</button>'; return; }
  else html += (r.tried ? '<p class="rd-count"><i>You said: <b>' + esc(r.tried.body) + '</b></i>' + (r.tried.correct ? '<span class="rd-m">✅</span>' : '') + '</p>' : '') + '<h2 class="rd-res">' + (list.length ? right + ' of ' + list.length + ' got it' : 'Nobody answered') + '</h2>' + (r.answer ? '<p class="rd-key">Answer: <b>' + esc(r.answer) + '</b></p>' : '');
  html += list.map(function (a) {
    var m = r.mine ? '<span class="rd-marks"><button type="button" data-mark="1" data-u="' + esc(a.id) + '" aria-label="Right" aria-pressed="' + (a.correct === true) + '">✅</button><button type="button" data-mark="0" data-u="' + esc(a.id) + '" aria-label="Wrong" aria-pressed="' + (a.correct === false) + '">❌</button></span>'
      : '<span class="rd-m">' + (a.correct === null ? '' : a.correct ? '✅' : '❌') + '</span>';
    return '<div class="rs rd-a' + (a.correct === null ? '' : ' set') + '">' + face(a.name.charAt(0).toUpperCase(), '') + '<div><b>' + esc(a.name) + (a.me ? ' (you)' : '') + '</b><p>' + esc(a.body) + '</p></div>' + m + '</div>';
  }).join('');
  if (r.mine && !r.done) html += '<button class="btn rd-end" type="button" data-end="1">End now</button>';
  if (r.replies.length) html += '<div class="rd-talk">' + r.replies.map(function (x) {
    return '<div class="rs">' + face(x.name.charAt(0).toUpperCase(), '') + '<div><div class="rt"><b>' + esc(x.name) + (x.me ? ' (you)' : '') + '</b>' +
      (x.can_delete ? '<button class="link sm" type="button" data-del="' + x.id + '">Delete</button>' : '') + '</div><p>' + esc(x.body) + '</p></div></div>';
  }).join('') + '</div>';
  $('#rd-rest').innerHTML = html;
  if (ended) $('#rd-rest').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  else if (old && r.replies.length > old.replies.length) box.scrollTop = box.scrollHeight;
}
async function picture(id) {
  if (!_pics[id]) { var res = await call('round_photo', { p_round: id }); if (res.data) _pics[id] = res.data; }
  var box = $('#rd-pic');
  if (!box || !_r || _r.id !== id) return;
  if (/^data:image\/(jpeg|webp|png);base64,[A-Za-z0-9+\/=]+$/.test(_pics[id] || '')) box.innerHTML = '<button type="button" id="rd-zoom" aria-label="Make the picture bigger"><img alt="The question" src="' + _pics[id] + '"></button>';
  else box.innerHTML = '<p class="empty">The picture did not load. Go back and open it again.</p>';
}
function dock(r) {
  var mode = _hid ? 'try' : r.done ? 'talk' : r.mine || r.sent ? '' : 'answer', t = $('#rd-text');
  $('#rd-dock').classList.toggle('hidden', !mode);
  if (t.dataset.mode !== mode) {
    if (t.dataset.mode !== 'talk') t.value = ''; // a late answer is not a message
    t.dataset.mode = mode;
  }
  t.placeholder = mode === 'answer' || mode === 'try' ? 'Your answer' : r.mine ? 'Explain it' : 'Ask why';
  t.maxLength = mode === 'talk' ? 280 : 200;
}
async function send() {
  var t = $('#rd-text'), text = t.value.trim(), r = _r;
  if (!r || !text) { t.focus(); return; }
  if (_hid) { if (await act('round_try', { p_round: r.id, p_body: text })) t.value = ''; }
  else if (r.done) { if (await act('round_reply', { p_round: r.id, p_body: text })) t.value = ''; }
  else if (await act('round_answer', { p_round: r.id, p_body: text })) t.value = '';
  registerDevice();
}
function zoom() {
  var d = document.createElement('dialog');
  d.className = 'rd-big';
  d.innerHTML = '<img alt="The question" src="' + _pics[_r.id] + '"><button class="btn" type="button">Close</button>';
  document.body.appendChild(d);
  d.addEventListener('close', function () { d.remove(); });
  d.addEventListener('click', function (e) { if (e.target.tagName === 'IMG') d.classList.toggle('in'); else d.close(); });
  d.showModal();
}

// ---------------------------------------------------------------- buttons
$('#rl-back').addEventListener('click', function () { openGroup(_group.id); });
$('#rl-new').addEventListener('click', function () { askNotify().then(registerDevice); openNew(); });
$('#rl-body').addEventListener('click', function (e) {
  var t = e.target.closest('[data-tab]'), b = e.target.closest('[data-round]'), o = e.target.closest('[data-older]');
  if (o) { loadOlder(o); return; }
  if (t) { _tab = t.dataset.tab; paintList(); } else if (b) open(b.dataset.round);
});
$('#rn-back').addEventListener('click', function () { stopMic(); openRounds(_group); });
$('#rn-add').addEventListener('click', function () { if (_photo) { _photo = ''; paintNew(); } else $('#rn-file').click(); });
$('#rn-file').addEventListener('change', pick);
$('#rn-mins').addEventListener('click', function (e) { var b = e.target.closest('[data-m]'); if (b) { _mins = +b.dataset.m; paintNew(); } });
$('#rn-send').addEventListener('click', drop);
$('#rd-back').addEventListener('click', function () { clearInterval(_clock); openRounds(_group); });
$('#rd-send').addEventListener('click', send);
$('#rd-text').addEventListener('keydown', function (e) { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); send(); } });
$('#rd-del').addEventListener('click', async function () {
  if (!_r || !await ask({ title: 'Delete this question?', text: 'The answers and points go with it.', yes: 'Delete', no: 'Keep it', danger: true })) return;
  if (await act('round_delete', { p_round: _r.id })) { clearInterval(_clock); openRounds(_group); }
});
$('#rd-body').addEventListener('click', async function (e) {
  var m = e.target.closest('[data-mark]'), d = e.target.closest('[data-del]');
  if (m) act('round_mark', { p_round: _r.id, p_user: m.dataset.u, p_ok: m.dataset.mark === '1' });
  else if (e.target.closest('[data-show]')) { markShown(_r.id); paint(Object.assign({}, _r, { now: now() + _off })); }
  else if (e.target.closest('#rd-zoom')) zoom();
  else if (e.target.closest('[data-end]')) act('round_end', { p_round: _r.id });
  else if (d && await ask({ title: 'Delete this message?', text: 'Nobody in the group will see it again.', yes: 'Delete', no: 'Keep it', danger: true })) act('round_unreply', { p_id: +d.dataset.del });
});
document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible' && on('group-round') && _r && !_busy) load(_r.id); });
