/* Dayman: showing a typed password, and getting back in after forgetting it. */

import { $, $$, LS, toast } from './utils.js';
import { currentUser, sendReset, setNewPassword } from './auth.js';

var EYE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/><path class="slash" d="M4 4l16 16"/></svg>';
var _nav = {};

// The link in the email comes back with its result after the #. Read it before
// Supabase does, because Supabase clears it.
var _back = new URLSearchParams(location.hash.replace(/^#/, ''));
var _recovery = _back.get('type') === 'recovery';
var _badLink = !!_back.get('error_code') || !!_back.get('error');
if (_badLink) history.replaceState(null, '', location.pathname + location.search);

function wireEyes() {
  $$('input[type=password]').forEach(function (input) {
    var box = document.createElement('div'), eye = document.createElement('button');
    box.className = 'pw-box';
    eye.type = 'button'; eye.className = 'pw-eye'; eye.innerHTML = EYE;
    input.parentNode.insertBefore(box, input);
    box.appendChild(input); box.appendChild(eye);
    function set(shown) {
      input.type = shown ? 'text' : 'password';
      input.autocapitalize = 'none'; input.spellcheck = false;
      eye.setAttribute('aria-label', shown ? 'Hide password' : 'Show password');
      eye.setAttribute('aria-pressed', shown ? 'true' : 'false');
    }
    set(false);
    eye.addEventListener('click', function () { set(input.type === 'password'); input.focus(); });
    // hidden again when the form is sent, so it is never left readable
    input.closest('.onb-form, .pw-form, .screen').addEventListener('click', function (e) {
      if (e.target.closest('.btn.primary')) set(false);
    }, true);
  });
}

function fail(id, text) { var p = $(id); p.textContent = text; p.classList.remove('hidden'); }

// ---------------------------------------------------------------- 1. ask for the link
var _from = 'signin';
function openReset(email) {
  $('#rs-email').value = email || '';
  $('#rs-err').classList.add('hidden');
  $('#rs-form').classList.remove('hidden');
  $('#rs-sent').classList.add('hidden');
  $('#rs-go').textContent = 'Send the link';
  $('#rs-go').classList.add('primary');
  _nav.show('reset');
}
async function send() {
  var email = $('#rs-email').value.trim(), btn = $('#rs-go');
  $('#rs-err').classList.add('hidden');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) { fail('#rs-err', 'Please enter a valid email.'); return; }
  btn.disabled = true; btn.textContent = 'Sending...';
  var res = await sendReset(email);
  btn.disabled = false;
  btn.textContent = res.error ? 'Send the link' : 'Send it again';
  btn.classList.toggle('primary', !!res.error); // once sent, the next step is in their inbox
  if (res.error) { fail('#rs-err', res.error); return; }
  // the same words whether or not the account exists, so nobody can test emails here
  $('#rs-to').textContent = email;
  $('#rs-form').classList.add('hidden');
  $('#rs-sent').classList.remove('hidden');
}

// ---------------------------------------------------------------- 2. back from the email
/* Returns true when it took over the screen. */
export function continueRecovery() {
  if (_badLink) {
    _badLink = false;
    openReset('');
    fail('#rs-err', 'That link has expired or was already used. Send a new one.');
    return true;
  }
  if (!_recovery || !currentUser()) return false;
  _recovery = false;
  $('#np-who').textContent = currentUser().email || '';
  _nav.show('newpass');
  return true;
}
async function save() {
  var pw = $('#np-pw').value, btn = $('#np-go');
  $('#np-err').classList.add('hidden');
  if (pw.length < 6) { fail('#np-err', 'Password must be at least 6 characters.'); return; }
  btn.disabled = true; btn.textContent = 'Saving...';
  var res = await setNewPassword(pw);
  btn.disabled = false; btn.textContent = 'Save password';
  if (res.error) { fail('#np-err', res.error); return; }
  $('#np-pw').value = '';
  LS.set('onboarded', true);
  toast('Password changed. You are logged in');
  _nav.plan();
}

export function initPassword(nav) {
  _nav = nav;
  wireEyes();
  $$('[data-forgot]').forEach(function (b) {
    b.addEventListener('click', function () {
      _from = b.dataset.forgot === 'onb-' ? 'onboarding' : 'signin';
      openReset($('#' + b.dataset.forgot + 'login-email').value.trim());
    });
  });
  $('#rs-back').addEventListener('click', function () { if (_from === 'onboarding') _nav.onboarding(); else _nav.signIn(); });
  $('#rs-go').addEventListener('click', send);
  $('#rs-email').addEventListener('keydown', function (e) { if (e.key === 'Enter') send(); });
  $('#np-go').addEventListener('click', save);
  $('#np-pw').addEventListener('keydown', function (e) { if (e.key === 'Enter') save(); });
}
