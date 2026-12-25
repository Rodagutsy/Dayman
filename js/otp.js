/* Dayman: the code sent by email after sign-up. The sixth number checks the
   code and logs the person in. There is no button. */

import { $, $$, LS, toast } from './utils.js';
import { currentUser, verifyCode, resendConfirmation } from './auth.js';

var LENGTH = 6, WAIT_MS = 60000; // the server allows one email a minute
var _nav = {}, _busy = false, _timer = null;

/* What we are waiting for: { email, from, sentAt }. Kept on the device, because
   the phone may close the app while the person reads the email. */
function waiting() { return LS.get('otp', null); }

export function openCode(email, from) {
  LS.set('otp', { email: email, from: from, sentAt: Date.now() });
  open();
}
function open() {
  $('#otp-to').textContent = waiting().email;
  $('#otp-input').value = '';
  say('');
  paint();
  _nav.show('otp');
  $('#otp-input').focus();
  clearInterval(_timer);
  _timer = setInterval(paintAgain, 1000);
  paintAgain();
}
/* Returns true when a code was still expected and the screen came back. */
export function continueCode() {
  var w = waiting();
  if (!w) return false;
  if (currentUser() || Date.now() - w.sentAt > 3600000) { LS.set('otp', null); return false; }
  open();
  return true;
}

function say(text) { $('#otp-err').textContent = text; }
function paint() {
  var v = $('#otp-input').value;
  $$('#otp-boxes i').forEach(function (b, i) {
    b.textContent = v.charAt(i);
    b.classList.toggle('on', i === Math.min(v.length, LENGTH - 1));
  });
  $('#otp-boxes').classList.toggle('busy', _busy);
}
function paintAgain() {
  var w = waiting(), btn = $('#otp-again');
  if (!w || document.body.dataset.screen !== 'otp') { clearInterval(_timer); return; }
  var left = Math.ceil((w.sentAt + WAIT_MS - Date.now()) / 1000);
  btn.disabled = left > 0;
  btn.textContent = left > 0 ? 'Send a new code in ' + left + 's' : 'Send a new code';
}

async function check() {
  var input = $('#otp-input'), w = waiting();
  if (_busy || !w || input.value.length !== LENGTH) return;
  _busy = true; input.readOnly = true; say(''); paint();
  var res = await verifyCode(w.email, input.value);
  _busy = false; input.readOnly = false;
  if (res.error) {
    if (!res.offline) input.value = ''; // offline: keep it, and try again once back
    say(res.error); paint(); input.focus();
    return;
  }
  clearInterval(_timer);
  LS.set('otp', null);
  input.blur(); paint();
  _nav.done(w.from, w.email);
}

export function initCode(nav) {
  _nav = nav;
  $('#otp-input').addEventListener('input', function () {
    this.value = this.value.replace(/\D/g, '').slice(0, LENGTH);
    if (this.value) say('');
    paint(); check();
  });
  window.addEventListener('online', function () { if (document.body.dataset.screen === 'otp') check(); });
  $('#otp-again').addEventListener('click', async function () {
    var w = waiting();
    if (!w) return;
    this.disabled = true;
    say('');
    var res = await resendConfirmation(w.email);
    if (res.error) { this.disabled = false; say(res.error); return; }
    w.sentAt = Date.now(); LS.set('otp', w);
    $('#otp-input').value = ''; paint(); paintAgain();
    toast('New code sent');
    $('#otp-input').focus();
  });
  $('#otp-back').addEventListener('click', function () {
    var w = waiting();
    clearInterval(_timer);
    LS.set('otp', null);
    _nav.back(w && w.from);
  });
}
