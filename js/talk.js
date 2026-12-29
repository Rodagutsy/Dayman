/* Dayman: questions and replies under what each person shared after a session.
   The group page has one row that opens the list, and each line opens its own
   talk. The server side is supabase/questions.sql. */

import { $, LS, esc, now, toast } from './utils.js';
import { ask } from './ask.js';
import { words } from './purpose.js';
import { call, say, face, openGroup } from './groups.js';
import { registerDevice } from './notify.js';

// Provided by app.js: show(screen), plan()
var _nav = {};
export function setTalkNav(nav) { _nav = nav; }

function id(l) { return l.session + ':' + l.about; }
// A message from someone else, in a talk this person is part of, not opened yet.
function isNew(l) { return !!l.latest && l.mine && l.latest > ((LS.get('talks', null) || {})[id(l)] || 0); }
function seen(key, at) {
  var m = LS.get('talks', null) || {};
  if (!at || m[key] >= at) return;
  m[key] = at;
  Object.keys(m).sort(function (a, b) { return m[b] - m[a]; }).slice(100).forEach(function (k) { delete m[k]; });
  LS.set('talks', m);
}

/* The words at the end of a shared line. */
function label(l, w) { return isNew(l) ? 'New reply' : l.replies ? l.replies + (l.replies === 1 ? ' reply' : ' replies') : l.me ? '' : w.askLink; }
export function talkLink(l, kind) {
  var t = label(l, words(kind));
  return t ? '<span class="tk-n' + (isNew(l) ? ' new' : '') + '">' + t + '</span>' : '';
}

// ---------------------------------------------------------------- the row on the group page
export function talkRow(list, kind) {
  if (!list || !list.length) return '';
  var n = list.filter(isNew).length;
  return '<button class="tk-row" type="button" data-act="lessons"><b>' + words(kind).shared + '</b><span class="' + (n ? 'new' : '') + '">' + (n ? n + ' new' : list.length) + '</span></button>';
}

// ---------------------------------------------------------------- everything the group shared
var _group = null;
function day(ms) {
  var d = new Date(ms), a = new Date(now()), n = Math.round((new Date(a.getFullYear(), a.getMonth(), a.getDate()) - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86400000);
  return n <= 0 ? 'Today' : n === 1 ? 'Yesterday' : n < 7 ? d.toLocaleDateString('en-GB', { weekday: 'long' }) : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}
export async function openLessons(group) {
  _group = group;
  var kind = (group.sessions || {}).kind;
  $('#gl-title').textContent = words(kind).shared;
  $('#gl-body').innerHTML = group.lessons ? lines(group.lessons, kind) : '<p class="empty">Loading...</p>';
  _nav.show('group-lessons');
  var res = await call('group_lessons', { p_group: group.id });
  if (document.body.dataset.screen !== 'group-lessons' || _group !== group) return;
  if (res.error) { if (!group.lessons) $('#gl-body').innerHTML = '<p class="empty">' + say(res.error) + '</p>'; return; }
  group.lessons = res.data;
  $('#gl-body').innerHTML = lines(res.data, kind);
}
function lines(list, kind) {
  var last = '';
  return list.map(function (l) {
    var d = day(l.start), head = d === last ? '' : '<h2 class="label tk-day">' + d + '</h2>';
    last = d;
    return head + '<button class="rs tk-line" type="button" data-talk="' + esc(id(l)) + '">' + face(l.name.charAt(0).toUpperCase(), '') +
      '<div><b>' + esc(l.name) + (l.me ? ' (you)' : '') + '</b><p>' + esc(l.learned) + '</p>' + talkLink(l, kind) + '</div></button>';
  }).join('');
}

// ---------------------------------------------------------------- one talk
var _talk = null, _back = null, _timer = null;
export async function openTalk(key, back) {
  var p = key.split(':');
  _back = back; _talk = null;
  $('#tk-title').textContent = '';
  $('#tk-body').innerHTML = '<p class="empty">Loading...</p>';
  $('#tk-text').value = '';
  $('#tk-text').placeholder = '';
  $('#tk-send').disabled = false;
  _nav.show('group-talk');
  await load(p[0], p[1]);
  clearInterval(_timer);
  _timer = setInterval(function () {
    if (document.body.dataset.screen !== 'group-talk') { clearInterval(_timer); return; }
    if (document.visibilityState === 'visible') load(p[0], p[1]);
  }, 15000);
}
async function load(session, about) {
  var res = await call('session_talk', { p_session: session, p_about: about });
  if (document.body.dataset.screen !== 'group-talk') return;
  if (res.error) { if (!_talk) $('#tk-body').innerHTML = '<p class="empty">' + say(res.error) + '</p>'; return; }
  if (_talk && _talk.replies.length > res.data.replies.length && _sending) return; // an older answer arrived late
  paint(res.data);
}
function paint(t) {
  var box = $('#tk-body'), more = !_talk || t.replies.length > _talk.replies.length, first = !_talk, w = words(t.kind);
  var same = _talk && JSON.stringify(_talk) === JSON.stringify(t);
  _talk = t;
  seen(t.session + ':' + t.about, t.replies.reduce(function (a, r) { return r.me ? a : Math.max(a, r.at); }, 0));
  if (same) return;
  $('#tk-title').textContent = t.me ? 'You' : t.name;
  $('#tk-text').placeholder = t.me ? 'Reply' : w.askThem(t.name);
  box.innerHTML = '<div class="tk-top"><i>' + esc(t.focus) + '</i><p>' + esc(t.learned) + '</p></div>' + t.replies.map(function (r) {
    return '<div class="rs">' + face(r.name.charAt(0).toUpperCase(), '') + '<div><div class="rt"><b>' + esc(r.name) + (r.me ? ' (you)' : '') + '</b>' +
      (r.can_delete ? '<button class="link sm" type="button" data-del="' + r.id + '">Delete</button>' : '') + '</div><p>' + esc(r.body) + '</p></div></div>';
  }).join('');
  if (more && !first) box.scrollTop = box.scrollHeight;
}
var _sending = false;
async function send() {
  var box = $('#tk-text'), text = box.value.trim(), t = _talk;
  if (!t || _sending) return;
  if (!text) { box.focus(); return; }
  _sending = true; $('#tk-send').disabled = true;
  var res = await call('session_reply', { p_session: t.session, p_about: t.about, p_body: text });
  _sending = false; $('#tk-send').disabled = false;
  if (res.error) { toast(say(res.error)); return; } // the text stays, to try again
  if (_talk !== t && (!_talk || id(_talk) !== id(t))) return;
  box.value = '';
  paint(res.data);
  registerDevice(); // so the answer can reach this phone
}
async function remove(rid) {
  if (!await ask({ title: 'Delete this message?', text: 'Nobody in the group will see it again.', yes: 'Delete', no: 'Keep it', danger: true })) return;
  var res = await call('session_unreply', { p_id: rid });
  if (res.error) toast(say(res.error)); else paint(res.data);
}

// ---------------------------------------------------------------- buttons
$('#gl-back').addEventListener('click', function () { openGroup(_group.id); });
$('#gl-body').addEventListener('click', function (e) {
  var b = e.target.closest('[data-talk]'), g = _group;
  if (b) openTalk(b.dataset.talk, function () { openLessons(g); });
});
$('#tk-back').addEventListener('click', function () { clearInterval(_timer); if (_back) _back(); else _nav.plan(); });
$('#tk-send').addEventListener('click', send);
$('#tk-text').addEventListener('keydown', function (e) { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); send(); } });
$('#tk-body').addEventListener('click', function (e) { var b = e.target.closest('[data-del]'); if (b) remove(+b.dataset.del); });
