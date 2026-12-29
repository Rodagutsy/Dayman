/* Dayman — entry point: wiring, resume, test hooks, service worker. */

import { $, $$, LS, now, today, setWarp, getWarp, toast, clearAppData } from './utils.js';
import { plan, getSession, setSession, history } from './state.js';
import { parseTasks, parseReply } from './parsing.js';
import { speak, unlockAudio, listen, speechLog, getMuted, setMuted } from './speech.js';
import { xpForDay, totalXp, levelOf, streakOf, earnedBadges, shiftIso } from './gamification.js';
import {
  startSession, saveSession, tick, curBlock, creditFocus, advance,
  moreTimeNow, remaining, renderSession, decide, showDecision,
  cancelAuto, autoSecsLeft, blockEnded, togglePause, markBlockDone,
  startTick, hasMoreBlocks, decideFromReply, returnToPlan, planAlerts, upcomingAlerts
} from './session.js';
import {
  show, refreshHints, buildTasksFromInput, allocate, renderSchedule,
  renderProgress, renderLevelBadge, account, renderHistory,
  renderRewards, renderSettings, finishDay, renderLastPlan, shuffleTasks, cancelPlan
} from './screens.js';
import { chime, tick as tickSfx, fanfare8bit, levelUp, breakStart, allDone } from './audio.js';
import { burst, xpFloat, levelUpFlash, showScanlines, hideScanlines } from './confetti.js';
import { runSplash } from './splash.js';
import {
  initAuth, signUp, signIn, signOut, currentUser, isConfigured,
  deleteAccount, changePassword, resendConfirmation
} from './auth.js';
import { syncNow, exportData } from './sync.js';
import { syncLeaderboard } from './leaderboard.js';
import { stopAlerts } from './notify.js';
import { ask } from './ask.js';
import { initCode, openCode, continueCode } from './otp.js';
import { initPassword, continueRecovery } from './password.js';
import { setTogetherNav, resumeTogether } from './together.js';
import { setTalkNav } from './talk.js';
import { setRoundNav } from './rounds.js';
import { setGroupNav, openGroups, openInvite, openCreate, readInvite, hasInvite, continueInvite, checkGroups } from './groups.js';
import { displayName, avatarInitial, setDisplayName, onIdentityChange, ensureIdentity, resetIdentity } from './identity.js';

// ---- plan init ----
function getGreeting() {
  var h = new Date().getHours();
  if (h < 12) return 'Good morning';
  if (h < 17) return 'Good afternoon';
  return 'Good evening';
}

function formatSliderTime(min) {
  var h = Math.floor(min / 60), m = min % 60;
  return h + 'h ' + (m < 10 ? '0' : '') + m + 'm';
}

// The task box grows with its text, up to just under half the screen.
function growTasks() {
  var el = $('#tasks-input');
  if (!el.offsetParent) return; // not on screen yet
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight + 4, Math.round(window.innerHeight * 0.45)) + 'px';
}

function checkReveal() {
  var hasTasks = ($('#tasks-input').value || '').trim().length > 0;
  var revealTime = $('#reveal-time');
  var revealTech = $('#reveal-tech');
  growTasks();
  var btn = $('#btn-map');
  if (revealTime) revealTime.classList.toggle('show', hasTasks);
  if (revealTech) revealTech.classList.toggle('show', hasTasks);
  if (btn) {
    btn.classList.toggle('cta-ready', hasTasks);
    btn.classList.toggle('cta-dim', !hasTasks);
    if (hasTasks) btn.classList.add('pulse'); else btn.classList.remove('pulse');
  }
}

var TIME_PRESETS = [
  { label: '1h', min: 60 },
  { label: '2h', min: 120 },
  { label: '4h', min: 240 },
  { label: '6h', min: 360 },
  { label: '12h', min: 720 },
  { label: '24h', min: 1440 }
];

function initTimeChips() {
  var container = $('#time-chips');
  if (!container) return;
  container.innerHTML = '';
  TIME_PRESETS.forEach(function (p) {
    var chip = document.createElement('button');
    chip.className = 'time-chip' + (p.min === plan.budget ? ' is-on' : '');
    chip.textContent = p.label;
    chip.addEventListener('click', function () {
      selectTime(p.min);
      checkReveal();
    });
    container.appendChild(chip);
  });
  var slider = $('#budget-slider');
  if (slider) {
    slider.value = plan.budget;
    updateTimeDisplay(plan.budget);
    slider.addEventListener('input', function () {
      var min = parseInt(this.value, 10);
      plan.budget = min;
      updateTimeDisplay(min);
      highlightTimeChip(min);
      saveDraft();
      checkReveal();
    });
  }
}

function selectTime(min) {
  plan.budget = min;
  var slider = $('#budget-slider');
  if (slider) slider.value = min;
  updateTimeDisplay(min);
  highlightTimeChip(min);
  saveDraft();
}

function updateTimeDisplay(min) {
  var el = $('#time-display');
  if (el) el.textContent = formatSliderTime(min);
}

function highlightTimeChip(min) {
  var chips = $$('#time-chips .time-chip');
  chips.forEach(function (c, i) {
    c.classList.toggle('is-on', TIME_PRESETS[i] && TIME_PRESETS[i].min === min);
  });
}

function saveDraft() {
  LS.set('draft', {
    plan: { budget: plan.budget, tech: plan.tech, customFocus: plan.customFocus, customBreak: plan.customBreak },
    tech: plan.tech
  });
}

// Custom timings are part of the draft, so they survive a refresh.
['#tech-focus', '#tech-break'].forEach(function (sel) {
  $(sel).addEventListener('input', function () {
    var v = parseInt(this.value, 10);
    if (isNaN(v)) return;
    if (sel === '#tech-focus') plan.customFocus = v; else plan.customBreak = v;
    saveDraft();
  });
});

// ---- technique list (flat cards) ----
var TECHS = [
  { id: 'pomodoro', name: 'Pomodoro', desc: '25 min focus, 5 min break',
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 2M9 2h6"/></svg>' },
  { id: '5217', name: '52/17', desc: '52 min focus, 17 min break',
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3h12M6 21h12M7 3c0 5 10 6 10 9s-10 4-10 9M17 3c0 5-10 6-10 9s10 4 10 9"/></svg>' },
  { id: 'deep', name: 'Deep blocks', desc: '50 min focus, 10 min break',
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="4" width="16" height="6" rx="1.5"/><rect x="4" y="14" width="16" height="6" rx="1.5"/></svg>' },
  { id: 'custom', name: 'Custom', desc: 'Set your own times',
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/></svg>' }
];

function initTechList() {
  var container = $('#tech-list');
  if (!container) return;
  container.innerHTML = '';
  TECHS.forEach(function (t, i) {
    var card = document.createElement('div');
    card.className = 'tech-card-item' + (t.id === plan.tech ? ' is-on' : '');
    card.dataset.tech = t.id;
    card.innerHTML =
      '<div class="tc-icon">' + t.icon + '</div>' +
      '<div class="tc-body">' +
        '<span class="tc-name">' + t.name + '</span>' +
        '<span class="tc-desc">' + t.desc + '</span>' +
      '</div>';
    card.addEventListener('click', function () { selectTech(t.id); });
    container.appendChild(card);
  });
}

function selectTech(id) {
  plan.tech = id;
  var cards = $$('#tech-list .tech-card-item');
  cards.forEach(function (c) { c.classList.toggle('is-on', c.dataset.tech === id); });
  $('#tech-custom').classList.toggle('hidden', plan.tech !== 'custom');
  saveDraft();
}

function paintIdentity() {
  var name = displayName();
  var nameEl = $('#plan-username');
  var avatarEl = $('#plan-avatar');
  var welcomeName = $('#welcome-name');
  if (nameEl) nameEl.textContent = name;
  if (avatarEl) avatarEl.textContent = avatarInitial();
  if (welcomeName) welcomeName.textContent = name;
  var pName = $('#profile-name');
  if (pName) pName.textContent = name;
  var pAvatar = $('#profile-avatar');
  if (pAvatar) pAvatar.textContent = avatarInitial();
  var sName = $('#settings-username');
  if (sName) sName.textContent = name;
}

function initPlan() {
  var d = LS.get('draft', null);
  if (d && d.plan) {
    plan.budget = d.plan.budget || 180;
    plan.tech = d.plan.tech || d.tech || 'pomodoro';
    if (typeof d.plan.customFocus === 'number') plan.customFocus = d.plan.customFocus;
    if (typeof d.plan.customBreak === 'number') plan.customBreak = d.plan.customBreak;
  }
  $('#tech-focus').value = plan.customFocus;
  $('#tech-break').value = plan.customBreak;
  $('#tasks-input').value = LS.get('lastInput', '');
  // greeting
  var greetEl = $('#greeting');
  if (greetEl) greetEl.textContent = getGreeting();
  // avatar + username come from the single identity source
  paintIdentity();
  // level badge
  renderLevelBadge();
  $('#lvl-badge').addEventListener('click', function () {
    this.classList.toggle('show-streak');
  });
  // time chips
  initTimeChips();
  // tech list
  initTechList();
  $('#tech-custom').classList.toggle('hidden', plan.tech !== 'custom');
  renderLastPlan();
  refreshHints();
  checkReveal();
}

function goPlan() {
  var own = getSession();
  if (own && !own.finished && own.paused && document.body.dataset.screen !== 'session' && LS.get('session', null)) { show('session'); renderSession(); return; } // your own plan was waiting
  if (hasInvite()) { openInvite(); return; } // an invitation is waiting
  show('plan');
  refreshHints();
  renderLevelBadge();
  renderLastPlan();
  paintIdentity();
  growTasks();
}

// ---- plan: mic (inline) ----
var planRec = null;

function showMicState(text, hide) {
  var el = $('#mic-state');
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('hidden', hide || !text);
}

$('#btn-mic-plan').addEventListener('click', function () {
  unlockAudio();
  var btn = this;
  if (planRec) { try { planRec.stop(); } catch (e) {} planRec = null; btn.classList.remove('on'); showMicState('', true); return; }
  var base = $('#tasks-input').value;
  planRec = listen({
    continuous: true,
    onPartial: function (p) { var el = $('#mic-live'); el.textContent = p; el.classList.remove('hidden'); },
    onFinal: function (f) {
      base = (base ? base.replace(/[\s]+$/, '') + ' ' : '') + f;
      $('#tasks-input').value = base;
      $('#mic-live').textContent = '';
      $('#mic-live').classList.add('hidden');
      refreshHints();
      checkReveal();
    },
    onState: function (s) {
      if (s === 'listening') { btn.classList.add('on'); showMicState('Listening\u2026', false); }
      else if (s === 'unavailable') { showMicState('Voice not supported', false); setTimeout(function () { showMicState('', true); }, 3000); }
      else if (s.indexOf('error') === 0) { showMicState('Mic problem', false); setTimeout(function () { showMicState('', true); }, 3000); btn.classList.remove('on'); planRec = null; }
      else if (s === 'ended') { btn.classList.remove('on'); planRec = null; showMicState('', true); }
    }
  });
  if (!planRec) btn.classList.remove('on');
});

$('#tasks-input').addEventListener('input', function () {
  LS.set('lastInput', this.value);
  growTasks();
  clearTimeout(this._t); var self = this;
  this._t = setTimeout(function () { refreshHints(); checkReveal(); }, 350);
});

// ---- navigation ----
$('#btn-map').addEventListener('click', function () {
  unlockAudio();
  buildTasksFromInput();
  if (!plan.tasks.length) { toast('Add a task first'); $('#tasks-input').focus(); return; }
  allocate();
  renderSchedule(true);
  show('schedule');
});
$('#btn-back-plan').addEventListener('click', function () { goPlan(); });

// ---- schedule tools: shuffle the order, or throw the plan away ----
$('#btn-rearrange').addEventListener('click', function () {
  if (!plan.tasks.length) return;
  if (shuffleTasks()) {
    allocate();
    renderSchedule();
    toast('New order');
    speak('Rearranged your day.', { interrupt: true });
  }
});
$('#btn-cancel-plan-top').addEventListener('click', async function () {
  if (!plan.tasks.length) return;
  if (!await ask({ title: 'Cancel this plan?', text: 'Your tasks will be cleared.', yes: 'Cancel plan', no: 'Keep my plan', danger: true })) return;
  cancelPlan();
  renderSchedule(true);
  goPlan();
  toast('Plan cancelled');
});

// ---- wizard card collapse/expand ----
$('#reveal-time .label').addEventListener('click', function () {
  var card = $('#reveal-time');
  if (card.classList.contains('show')) card.classList.toggle('collapsed');
});
$('#reveal-tech .label').addEventListener('click', function () {
  var card = $('#reveal-tech');
  if (card.classList.contains('show')) card.classList.toggle('collapsed');
});
$('#btn-start').addEventListener('click', startSession);
$$('#prog-seg .seg-btn').forEach(function (b) {
  b.addEventListener('click', function () {
    var tab = b.dataset.tab;
    import('./screens.js').then(function (m) { m.setProgTab(tab); renderProgress(); });
    var bd = $('#screen-progress .body'); if (bd) bd.scrollTop = 0;
  });
});
$('#btn-full-history').addEventListener('click', function () { renderHistory(); show('history'); });
$('#btn-hist-back').addEventListener('click', function () { renderProgress(); show('progress'); });

// ---- bottom nav ----
$('#bottom-nav').addEventListener('click', function (e) {
  var tab = e.target.closest('.nav-tab');
  if (!tab) return;
  var screen = tab.dataset.screen;
  unlockAudio();
  if (screen === 'plan') { goPlan(); }
  else if (screen === 'progress') { renderProgress(); show('progress'); }
  else if (screen === 'groups') { openGroups(); }
  else if (screen === 'rewards') { renderRewards(); show('rewards'); }
  else if (screen === 'settings') { renderSettings(); show('settings'); }
});

// ---- settings ----
$('#btn-settings-voice').addEventListener('click', function () {
  var muted = LS.get('muted', false);
  LS.set('muted', !muted);
  this.setAttribute('aria-checked', muted ? 'true' : 'false');
  if (muted && window.speechSynthesis) speechSynthesis.cancel();
  toast(muted ? 'Voice coach on' : 'Voice coach off');
});
$('#btn-settings-account').addEventListener('click', function () {
  // signed-in users go to their Profile; guests go to the sign-in page
  if (currentUser()) { initProfile(); show('profile'); return; }
  initSignin(); openSignin();
});
$('#btn-settings-signout').addEventListener('click', async function () {
  if (!await ask({ title: 'Sign out?', text: 'Your data stays on this device.', yes: 'Sign out', no: 'Stay signed in' })) return;
  await syncNow();
  await stopAlerts();
  await signOut();
  resetIdentity();
  toast('Signed out');
  renderSettings();
  goPlan();
});
$('#btn-settings-clear').addEventListener('click', async function () {
  if (!await ask({ title: 'Clear all data?', text: 'Your history, badges and settings will be removed from this device.', yes: 'Clear all data', no: 'Keep my data', danger: true })) return;
  try { clearAppData(); } catch (e) {}
  toast('All data cleared');
  renderLevelBadge();
  goPlan();
});

// ---- session controls ----
$('#btn-pause').addEventListener('click', function () {
  var session = getSession();
  if (!session) return;
  if (!session.paused) speak('Paused.', { interrupt: true });
  else speak('Resuming.', { interrupt: true });
  togglePause();
});
$('#btn-skip').addEventListener('click', function () {
  var session = getSession();
  if (!session) return;
  creditFocus();
  speak('Skipping ahead.', { interrupt: true });
  advance();
});
$('#btn-more').addEventListener('click', moreTimeNow);
$('#btn-done').addEventListener('click', function () {
  var session = getSession();
  if (!session) return;
  var b = curBlock();
  creditFocus();
  if (!b || b.type !== 'focus') { advance(); return; }
  // Only ask when "Done" is unclear: the task still has blocks in the plan.
  if (hasMoreBlocks()) { showDecision(); speak($('#decision-q').textContent, { interrupt: true }); }
  else decide('done');
});
$('#btn-mute').addEventListener('click', function () {
  var m = !getMuted(); setMuted(m);
  if (m && window.speechSynthesis) speechSynthesis.cancel();
  renderSession();
  toast(m ? 'Voice coach off' : 'Voice coach on');
});
$('#btn-quit').addEventListener('click', function () {
  var session = getSession();
  if (!session) { show('plan'); return; }
  creditFocus();
  import('./screens.js').then(function (m) { m.finishDay(); });
});
// Cancel the rest of the day: bank the real time worked, keep the record.
$('#btn-cancel-plan').addEventListener('click', async function () {
  if (!getSession()) return;
  if (!await ask({ title: 'Stop for today?', text: 'Your focused time is saved.', yes: 'Stop for today', no: 'Keep going', danger: true })) return;
  var session = getSession();
  if (!session || session.finished) return; // the plan ended while the question was open
  creditFocus();
  var cb = curBlock();
  if (cb && cb.type === 'focus') markBlockDone();
  import('./screens.js').then(function (m) { m.finishDay({ cancelled: true }); });
});

// ---- decision buttons ----
$$('#decision [data-dec]').forEach(function (b) {
  b.addEventListener('click', function () {
    var v = b.dataset.dec;
    if (/^\d+$/.test(v)) decide('extend', parseInt(v, 10)); else decide(v);
  });
});
$('#dec-add').addEventListener('click', function () {
  var v = parseInt($('#dec-min').value, 10);
  if (!v || v < 1) { toast('Type a number'); return; }
  $('#dec-min').value = '';
  decide('extend', v);
});
$('#btn-dec-custom-toggle').addEventListener('click', function () {
  var dc = $('#dcustom');
  var open = dc.classList.toggle('show');
  this.textContent = open ? 'Fewer options' : 'More options';
});

// ---- decision mic ----
var decRecLocal = null;
$('#btn-mic-dec').addEventListener('click', function () {
  var btn = this;
  if (decRecLocal) { try { decRecLocal.stop(); } catch (e) {} decRecLocal = null; btn.classList.remove('on'); return; }
  if (window.speechSynthesis) speechSynthesis.cancel();
  decRecLocal = listen({
    onPartial: function (p) { $('#dec-live').textContent = p; },
    onFinal: function (f) {
      $('#dec-live').textContent = f;
      var r = parseReply(f);
      if (!r) { $('#dec-live').textContent = '\u201c' + f + '\u201d was not understood. Try \u201cfinished\u201d or \u201cten more minutes\u201d.'; return; }
      decideFromReply(r);
    },
    onState: function (s) {
      if (s === 'listening') { btn.classList.add('on'); $('#dec-live').textContent = 'Listening\u2026'; }
      else if (s === 'unavailable') { $('#dec-live').textContent = 'Voice is not supported here. Use the buttons.'; }
      else if (s.indexOf('error') === 0) { $('#dec-live').textContent = 'The microphone is not working. Use the buttons.'; btn.classList.remove('on'); decRecLocal = null; }
      else if (s === 'ended') { btn.classList.remove('on'); decRecLocal = null; }
    }
  });
});

// ---- recap ----
$('#btn-recap-home').addEventListener('click', function () { setSession(null); goPlan(); });
$('#btn-recap-done').addEventListener('click', function () {
  setSession(null);
  var a = account();
  if (!a && LS.get('signinAsked', '') !== today()) {
    LS.set('signinAsked', today());
    initSignin(); openSignin();
    return;
  }
  goPlan();
});
// Re-run the plan: same tasks, fresh budget allocation.
$('#btn-recap-again').addEventListener('click', function () {
  setSession(null);
  var h = history();
  var dates = Object.keys(h).sort();
  var rec = dates.length ? h[dates[dates.length - 1]] : null;
  var names = rec && rec.tasks ? rec.tasks.map(function (t) { return t.name; }) : [];
  // bring back the tasks that did not fit into the last plan
  LS.get('postponed', []).forEach(function (n) { if (names.indexOf(n) < 0) names.push(n); });
  if (names.length) {
    var input = $('#tasks-input');
    if (input) { input.value = names.join(', '); LS.set('lastInput', input.value); }
  }
  goPlan();
  checkReveal();
  toast('Your tasks are ready again');
});

// ---- auth forms (sign-in page + onboarding) ----
// Shared wiring for the sign up / log in tabs. prefix is the id prefix
// ('onb-' for onboarding, 'si-' for the dedicated sign-in page). onSuccess
// runs after a successful sign up / log in and is told which one it was.
function wireAuthForm(prefix, onSuccess) {
  var tabEls = $$('.' + prefix + 'tab');
  tabEls.forEach(function (t) {
    t.addEventListener('click', function () {
      tabEls.forEach(function (b) { b.classList.remove('is-on'); });
      t.classList.add('is-on');
      var tab = t.dataset.tab;
      var sf = $('#' + prefix + 'form-signup');
      var lf = $('#' + prefix + 'form-login');
      if (sf) sf.classList.toggle('hidden', tab !== 'signup');
      if (lf) lf.classList.toggle('hidden', tab !== 'login');
    });
  });
  // signup
  var suBtn = $('#' + prefix + 'signup-go');
  if (suBtn) suBtn.addEventListener('click', async function () {
    var name = ($('#' + prefix + 'signup-name').value || '').trim();
    var email = ($('#' + prefix + 'signup-email').value || '').trim();
    var pw = $('#' + prefix + 'signup-pw').value || '';
    var errEl = $('#' + prefix + 'signup-err');
    errEl.classList.add('hidden');
    if (!name) { errEl.textContent = 'Please enter your name.'; errEl.classList.remove('hidden'); return; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      errEl.textContent = 'Please enter a valid email.'; errEl.classList.remove('hidden'); return;
    }
    if (pw.length < 6) {
      errEl.textContent = 'Password must be at least 6 characters.'; errEl.classList.remove('hidden'); return;
    }
    var emailInput = $('#' + prefix + 'signup-email'), pwInput = $('#' + prefix + 'signup-pw');
    if (emailInput) emailInput.disabled = true;
    if (pwInput) pwInput.disabled = true;
    this.disabled = true; this.textContent = 'Creating...';
    var res = await signUp(email, pw, name);
    if (emailInput) emailInput.disabled = false;
    if (pwInput) pwInput.disabled = false;
    this.disabled = false; this.textContent = 'Create account';
    if (res.error) { errEl.textContent = res.error; errEl.classList.remove('hidden'); return; }
    if (res.needsConfirm) {
      // No session yet: the code from the email comes first. Remember the
      // sign-up, so the welcome page appears after it.
      LS.set('newAccount', (res.email || email).toLowerCase());
      if (pwInput) pwInput.value = '';
      openCode(res.email || email, prefix);
      return;
    }
    await syncNow();
    await ensureIdentity();
    onSuccess('signup', email);
  });
  // login
  var liBtn = $('#' + prefix + 'login-go');
  if (liBtn) liBtn.addEventListener('click', async function () {
    var email = ($('#' + prefix + 'login-email').value || '').trim();
    var pw = $('#' + prefix + 'login-pw').value || '';
    var errEl = $('#' + prefix + 'login-err');
    errEl.classList.add('hidden');
    if (!email || !pw) { errEl.textContent = 'Enter email and password.'; errEl.classList.remove('hidden'); return; }
    var emailInput = $('#' + prefix + 'login-email'), pwInput = $('#' + prefix + 'login-pw');
    if (emailInput) emailInput.disabled = true;
    if (pwInput) pwInput.disabled = true;
    this.disabled = true; this.textContent = 'Logging in...';
    var res = await signIn(email, pw);
    if (emailInput) emailInput.disabled = false;
    if (pwInput) pwInput.disabled = false;
    this.disabled = false; this.textContent = 'Log in';
    if (res.needsConfirm) { // signed up earlier, but never entered the code
      if (pwInput) pwInput.value = '';
      LS.set('newAccount', email.toLowerCase());
      openCode(email, prefix);
      var sent = await resendConfirmation(email);
      if (sent.error) toast(sent.error);
      return;
    }
    if (res.error) { errEl.textContent = res.error; errEl.classList.remove('hidden'); return; }
    await syncNow();
    await ensureIdentity();
    onSuccess('login', email);
  });
}

function resetAuthForms(prefix) {
  $$('.' + prefix + 'tab').forEach(function (t) {
    t.classList.toggle('is-on', t.dataset.tab === 'signup');
  });
  var sf = $('#' + prefix + 'form-signup'), lf = $('#' + prefix + 'form-login');
  if (sf) sf.classList.remove('hidden');
  if (lf) lf.classList.add('hidden');
  var e1 = $('#' + prefix + 'signup-err'), e2 = $('#' + prefix + 'login-err');
  if (e1) e1.classList.add('hidden');
  if (e2) e2.classList.add('hidden');
}

function continueAsGuest() {
  LS.set('onboarded', true);
  goPlan();
}

/* New account: one welcome page, then the planner. */
function leaveWelcome() {
  hideScanlines();
  goPlan();
}

/* The welcome belongs to the account, not the device, so a second account made
   on the same device still gets its own welcome page. */
function welcomedKey() {
  var u = currentUser();
  return 'welcomed:' + (u && u.id ? u.id : 'guest');
}
function hasWelcomed() {
  return LS.get(welcomedKey(), false);
}

function celebrateWelcome() {
  LS.set(welcomedKey(), true);
  LS.set('newAccount', null);
  paintIdentity();
  show('welcome');
  burst(160);
  fanfare8bit();
  speak('Welcome to Dayman, ' + displayName() + '.', { interrupt: true });
}
$('#welcome-plan').addEventListener('click', function () {
  leaveWelcome();
  $('#tasks-input').focus();
});

// Where each form leads once the person is in.
function loggedIn(prefix, how, email) {
  if (prefix === 'onb-') LS.set('onboarded', true);
  afterLogin(how, email, prefix === 'onb-' ? goPlan : function () { renderSettings(); show('settings'); });
}

// ---- onboarding (first boot) ----
var _onbWired = false;
function openOnboarding() {
  resetAuthForms('onb-');
  show('onboarding');
}

function initOnboarding() {
  if (_onbWired) { openOnboarding(); return; }
  _onbWired = true;
  wireAuthForm('onb-', function (how, email) { loggedIn('onb-', how, email); });
  $('#onb-guest').addEventListener('click', continueAsGuest);
  openOnboarding();
}

// ---- dedicated sign-in page (from Settings / recap) ----
var _siWired = false;
function openSignin() {
  resetAuthForms('si-');
  show('signin');
}

function initSignin() {
  if (_siWired) return;
  _siWired = true;
  wireAuthForm('si-', function (how, email) { loggedIn('si-', how, email); });
  $('#si-back').addEventListener('click', function () {
    if (hasInvite()) { openInvite(); return; }
    if (LS.get('afterSignIn', null)) { LS.set('afterSignIn', null); openGroups(); return; }
    renderSettings(); show('settings');
  });
}

/* Only a new account sees the welcome page: right after signing up, or at the
   first login after confirming the email. Everyone else goes straight in. */
function afterLogin(how, email, next) {
  paintIdentity();
  if (hasInvite()) { LS.set('onboarded', true); LS.set(welcomedKey(), true); LS.set('newAccount', null); continueInvite(); return; }
  checkGroups();
  if (LS.get('afterSignIn', null) === 'create') { LS.set('afterSignIn', null); LS.set(welcomedKey(), true); openCreate(); return; }
  var isNew = how === 'signup' || LS.get('newAccount', null) === String(email).toLowerCase();
  if (isNew && !hasWelcomed()) celebrateWelcome(); else next();
}

// ---- profile ----
function initProfile() {
  var u = currentUser();
  var a = account();
  var name = displayName();
  $('#profile-avatar').textContent = avatarInitial();
  $('#profile-name').textContent = name;
  $('#profile-email').textContent = u ? u.email : (a ? a.email : 'Guest mode');
  $('#profile-email-desc').textContent = u ? u.email : 'No account linked';
  $('#profile-name-input').value = name;
  // The password form always starts closed and empty.
  $('#profile-pw-form').classList.add('hidden');
  $('#btn-profile-change-pw').textContent = 'Change';
  $('#pw-err').classList.add('hidden');
  ['#pw-current', '#pw-new', '#pw-confirm'].forEach(function (sel) { $(sel).value = ''; });
  wireProfile();
}

// Buttons are connected once; the page itself is refreshed on every visit.
var _profileWired = false;
function wireProfile() {
  if (_profileWired) return;
  _profileWired = true;
  var nameInput = $('#profile-name-input');
  if (nameInput) {
    nameInput.addEventListener('change', function () {
      var v = this.value.trim();
      if (!v) { this.value = displayName(); return; }
      if (!setDisplayName(v)) { this.value = displayName(); return; }
      toast('Name updated everywhere');
      this.value = displayName();
    });
  }
  // change email (not available yet)
  var ce = $('#btn-profile-change-email');
  if (ce) ce.addEventListener('click', function () { toast('Email change coming soon'); });
  // change password
  var pwBtn = $('#btn-pw-save');
  if (pwBtn) {
    pwBtn.addEventListener('click', async function () {
      if (!currentUser()) { toast('Log in to change your password'); return; }
      var cur = $('#pw-current').value || '';
      var nw = $('#pw-new').value || '';
      var cf = $('#pw-confirm').value || '';
      var err = $('#pw-err');
      err.classList.add('hidden');
      if (!cur) { err.textContent = 'Enter your current password.'; err.classList.remove('hidden'); return; }
      if (nw.length < 6) { err.textContent = 'New password must be at least 6 characters.'; err.classList.remove('hidden'); return; }
      if (nw !== cf) { err.textContent = 'The new passwords do not match.'; err.classList.remove('hidden'); return; }
      this.disabled = true; this.textContent = 'Saving...';
      var res = await changePassword(cur, nw);
      this.disabled = false; this.textContent = 'Update password';
      if (res.error) { err.textContent = res.error; err.classList.remove('hidden'); return; }
      $('#pw-current').value = ''; $('#pw-new').value = ''; $('#pw-confirm').value = '';
      toast('Password updated');
      speak('Password updated.', { interrupt: true });
    });
  }
  var legacyPw = $('#btn-profile-change-pw');
  if (legacyPw) legacyPw.addEventListener('click', function () {
    var form = $('#profile-pw-form');
    if (!form) return;
    var open = form.classList.toggle('hidden');
    if (!open) { var f = $('#pw-current'); if (f) f.focus(); }
    this.textContent = open ? 'Change' : 'Close';
  });
  // export
  $('#btn-profile-export').addEventListener('click', function () {
    exportData();
    toast('Data exported');
  });
  // delete
  $('#btn-profile-delete').addEventListener('click', async function () {
    if (!await ask({ title: 'Delete your account?', text: 'Your login, history and leaderboard scores will be removed for good.', yes: 'Delete my account', no: 'Keep my account', danger: true })) return;
    if (!await ask({ title: 'Are you sure?', text: 'This cannot be undone.', yes: 'Yes, delete it', no: 'Keep my account', danger: true })) return;
    var res = await deleteAccount();
    if (res.error) { toast(res.error); return; }
    clearAppData();
    resetIdentity();
    toast('Your account was deleted');
    goPlan();
  });
}

function renderProfileDisplay() { paintIdentity(); }

$('#btn-profile-back').addEventListener('click', function () { renderSettings(); show('settings'); });

// Rename anywhere propagates to every surface.
onIdentityChange(function () {
  paintIdentity();
  renderSettings();
});

// ---- any interaction cancels auto-advance ----
['pointerdown', 'keydown'].forEach(function (ev) {
  document.addEventListener(ev, function () {
    var session = getSession();
    if (session && session.awaiting && session.autoUntil) cancelAuto('Waiting for your answer');
  }, true);
});

// ---- resume a running session ----
(function resume() {
  var s = LS.get('session', null);
  if (!s || !s.blocks || !s.blocks.length || s.finished ||
      (s.idx >= s.blocks.length && !s.ended)) { LS.set('session', null); return; }
  setSession(s);
  show('session');
  // Paused on an earlier day: save what was worked and close it.
  if (s.paused && s.date !== today()) { finishDay({ cancelled: true }); return; }
  startTick(tick);
  returnToPlan();
})();

// ---- study groups ----
setGroupNav({
  show: show,
  plan: function () { if (LS.get('onboarded', false)) goPlan(); else initOnboarding(); },
  signIn: function (tab) {
    initSignin(); openSignin();
    if (tab === 'login') $('#si-tab-login').click();
  }
});
initCode({
  show: show,
  done: async function (prefix, email) {
    await syncNow();
    await ensureIdentity();
    loggedIn(prefix, 'signup', email);
  },
  back: function (prefix) { if (prefix === 'onb-') initOnboarding(); else { initSignin(); openSignin(); } }
});
initPassword({
  show: show,
  plan: function () { ensureIdentity().then(function () { paintIdentity(); syncNow(); goPlan(); }); },
  signIn: function () { initSignin(); openSignin(); $('#si-tab-login').click(); },
  onboarding: function () { initOnboarding(); $('.onb-tab[data-tab=login]').click(); }
});
setTogetherNav({
  show: function (name) {
    // one timer at a time: your own plan waits until the group session ends
    if (name === 'together') { var own = getSession(); if (own && !own.finished && !own.paused) togglePause(); }
    show(name);
  },
  plan: function () { goPlan(); }
});
setRoundNav({ show: show });
setTalkNav({ show: show, plan: function () { goPlan(); } });
readInvite();

// ---- splash → boot ----
(function bootApp() {
  var hasSession = !!getSession();
  var onboarded = LS.get('onboarded', false);

  async function afterSplash() {
    initPlan();
    await initAuth().catch(function () {});
    if (currentUser()) {
      if (await syncNow()) syncLeaderboard(); // days finished offline count too
      renderLevelBadge();
      renderLastPlan();
    }
    await ensureIdentity();
    checkGroups();
    if (continueRecovery()) return;
    if (continueCode()) return;
    if (await resumeTogether()) return;
    if (hasInvite()) {
      paintIdentity();
      openInvite();
    } else if (!onboarded) {
      initOnboarding();
    } else {
      paintIdentity();
      show('plan');
      growTasks();
    }
  }

  if (hasSession) {
    var splashEl = document.getElementById('splash');
    if (splashEl) splashEl.style.display = 'none';
    initPlan();
    // The account is needed for alerts and for saving the day at the end.
    initAuth().catch(function () {}).then(async function () {
      if (currentUser() && await syncNow()) syncLeaderboard();
      await ensureIdentity();
      paintIdentity();
      if (continueRecovery()) return;
    if (continueCode()) return;
      if (await resumeTogether()) return;
      planAlerts();
    });
  } else {
    runSplash(function () {
      afterSplash();
    });
  }
})();

// ---- service worker ----
if ('serviceWorker' in navigator) {
  // A new version was just saved: start it now, but never in the middle of
  // something. Usually this happens while the splash is still showing.
  var _updating = !!navigator.serviceWorker.controller, _newVersion = false;
  var switchVersion = function () {
    if (!_newVersion) return;
    var own = getSession(), screen = document.body.dataset.screen;
    if ((own && !own.finished) || LS.get('together', null)) return;
    var starting = performance.now() < 5000 && !document.body.dataset.booted;
    var idle = document.visibilityState === 'hidden' && ['plan', 'progress', 'groups', 'rewards', 'settings'].indexOf(screen) >= 0;
    if (starting || idle) { _newVersion = false; location.reload(); }
  };
  navigator.serviceWorker.addEventListener('controllerchange', function () {
    if (!_updating) { _updating = true; return; } // the very first visit
    _newVersion = true; switchVersion();
  });
  document.addEventListener('visibilitychange', switchVersion);
  window.addEventListener('load', function () {
    // The SW's activate handler prunes old caches; just register here.
    navigator.serviceWorker.register('sw.js').then(function (reg) {
      if (reg.waiting) reg.waiting.postMessage('skip');
    }).catch(function () {});
  });
}

// ---- test hooks (only when ?test=1) ----
if (/(?:\?|&)test=1/.test(location.search)) {
window.__ds = {
  speechLog: speechLog,
  warp: function (ms) { setWarp(ms); tick(); return getWarp(); },
  state: function () {
    var session = getSession();
    return {
      screen: document.body.dataset.screen,
      idx: session && session.idx,
      blocks: session && session.blocks.map(function (b) { return b.type + ':' + b.name + ':' + b.min; }),
      remaining: session ? Math.round(remaining() / 1000) : null,
      awaiting: session && session.awaiting,
      actualMs: session && session.actualMs,
      ext: session && session.ext,
      countdown: $('#countdown').textContent
    };
  },
  plan: function () { return plan; },
  parseTasks: parseTasks,
  parseReply: parseReply,
  autoSecs: autoSecsLeft,
  xpForDay: xpForDay,
  totalXp: function () { return totalXp(); },
  level: function () { return levelOf(totalXp()); },
  streak: function () { return streakOf(); },
  badges: function () { return earnedBadges(); },
  history: history,
  alerts: function () { return upcomingAlerts(getSession()).map(function (a) { return [Math.round((a.at - now()) / 1000), a.title, a.body]; }); },
  account: account,
  refresh: function () { renderLevelBadge(); renderLastPlan(); paintIdentity(); },
  displayName: function () { return displayName(); },
  setName: function (n) { return setDisplayName(n); },
  breakReserve: function (min, tech) { return import('./screens.js').then(function (m) { return m.breakReserve(min, tech); }); },
  finishDay: function (opts) { return import('./screens.js').then(function (m) { m.finishDay(opts); }); },
  cancelPlan: function () { cancelPlan(); },
  renderSchedule: function (reset) { renderSchedule(!!reset); },
  seedDemo: function () {
    var h = history();
    var recipe = [
      [1, [['design a flyer', 30, 35, 1, true], ['fix the booking form', 45, 45, 0, true], ['write the newsletter', 25, 20, 0, false]], 9],
      [2, [['design and develop the hero section', 50, 55, 1, true], ['client call notes', 25, 25, 0, true]], 8],
      [3, [['edit the promo video', 50, 50, 0, true], ['invoices', 25, 25, 0, true], ['inbox zero', 25, 15, 0, true]], 7],
      [4, [['landing page copy', 50, 40, 0, true]], 10],
      [6, [['brand moodboard', 50, 60, 2, true], ['pitch deck', 50, 45, 0, true]], 9],
      [7, [['fix the booking form', 45, 50, 1, true]], 11],
      [9, [['design a flyer', 30, 30, 0, true], ['newsletter', 25, 25, 0, true]], 8],
      [12, [['photo edits', 50, 45, 0, true]], 13],
      [16, [['site audit', 50, 55, 1, true], ['seo fixes', 25, 25, 0, true]], 9]
    ];
    recipe.forEach(function (r) {
      var iso = shiftIso(today(), -r[0]);
      var tasks = r[1].map(function (t) {
        return { name: t[0], planned: t[1], actual: t[2], ext: t[3], done: t[4] };
      });
      h[iso] = {
        date: iso, tasks: tasks, seed: true, startHour: r[2],
        focus: tasks.reduce(function (a, t) { return a + t.actual; }, 0),
        ext: tasks.reduce(function (a, t) { return a + t.ext; }, 0),
        longest: tasks.reduce(function (a, t) { return Math.max(a, t.actual); }, 0),
        // finished blocks in ~25 min chunks, matching the new XP formula
        blocksDone: tasks.reduce(function (a, t) {
          return a + (t.done ? Math.max(1, Math.round(t.actual / 25)) : 0);
        }, 0),
        sessions: 1
      };
    });
    LS.set('history', h);
    LS.set('badges', earnedBadges(h));
    renderLevelBadge();
    return Object.keys(h).length;
  },
  clearSeed: function () {
    var h = history();
    Object.keys(h).forEach(function (d) { if (h[d] && h[d].seed) delete h[d]; });
    LS.set('history', h);
    renderLevelBadge();
    return Object.keys(h).length;
  },
  reset: function () { try { clearAppData(); } catch (e) {} }
};
}
