/* Dayman — Supabase auth: signup, login, logout, session. */

import { getClient, isConfigured } from './supabase.js';
import { LS } from './utils.js';

var _user = null;
var _listeners = [];
var _watching = false;

export { isConfigured };

export function currentUser() { return _user; }

export function onAuthChange(fn) { _listeners.push(fn); }

function notify() { _listeners.forEach(function (fn) { try { fn(_user); } catch (e) {} }); }

export async function initAuth() {
  var sb = getClient();
  if (!sb) return null;
  try {
    var res = await sb.auth.getSession();
    _user = res.data.session ? res.data.session.user : null;
  } catch (e) { _user = null; }
  if (!_watching) {
    _watching = true;
    sb.auth.onAuthStateChange(function (event, session) {
      _user = session ? session.user : null;
      LS.set('account', _user ? { email: _user.email, status: 'active', savedAt: Date.now() } : null);
      notify();
    });
  }
  return _user;
}

// Re-read the session.
export async function refreshSession() {
  var sb = getClient();
  if (!sb) return null;
  try {
    var res = await sb.auth.getSession();
    _user = res.data.session ? res.data.session.user : null;
  } catch (e) { _user = null; }
  if (_user) {
    LS.set('account', { email: _user.email, status: 'active', savedAt: Date.now() });
  }
  notify();
  return _user;
}

/* Server messages, in words a person can act on. */
function plain(e) {
  var m = String((e && e.message) || '');
  console.warn('Auth:', m);
  if (/database error/i.test(m)) return 'We could not create your account. The problem is on our side. Please try again later.';
  if (/invalid login/i.test(m)) return 'That email or password is not right.';
  if (/token has expired|invalid.*(token|otp)|(token|otp).*invalid/i.test(m)) return 'That code is wrong or has expired.';
  if (/already registered/i.test(m)) return 'That email already has an account. Log in instead.';
  if (/rate limit|security purposes/i.test(m)) return 'Too many tries. Wait a few minutes, then try again.';
  if (/not authorized|sending .*email/i.test(m)) return 'We could not send the email. Please try again later.';
  if (/different from the old/i.test(m)) return 'Choose a password you have not used before.';
  if (/fetch|network/i.test(m)) return 'You seem to be offline. Check your connection and try again.';
  return m || 'Something went wrong. Please try again.';
}

/* Password signup. When the project requires email confirmation Supabase
   returns no session, so we report needsConfirm and the UI asks for the code
   from the email (js/otp.js). A brand-new account is the only path to a congratulations
   page — Supabase returns an identity-less user for an email that exists. */
export async function signUp(email, password, name) {
  var sb = getClient();
  if (!sb) return { error: 'Supabase not configured' };
  try {
    var res = await sb.auth.signUp({
      email: email, password: password,
      options: { data: { display_name: name || '' } } // becomes the profile name
    });
    if (res.error) return { error: plain(res.error) };
    var user = res.data.user || null;
    if (res.data.session) {
      _user = user;
      LS.set('account', { email: email, status: 'active', savedAt: Date.now() });
      notify();
      return { user: user, needsConfirm: false };
    }
    var identities = (user && user.identities) || [];
    if (!identities.length) return { error: 'That email already has an account. Log in instead.' };
    return { user: user, needsConfirm: true, email: email };
  } catch (e) { return { error: plain(e) }; }
}

export async function verifyCode(email, code) {
  var sb = getClient();
  if (!sb) return { error: 'You need to be online for this.', offline: true };
  try {
    var res = await sb.auth.verifyOtp({ email: email, token: code, type: 'email' });
    if (res.error) return { error: plain(res.error), offline: /fetch|network/i.test(res.error.message || '') };
    _user = res.data.user;
    LS.set('account', { email: _user.email, status: 'active', savedAt: Date.now() });
    notify();
    return { ok: true };
  } catch (e) { return { error: plain(e), offline: true }; }
}

export async function resendConfirmation(email) {
  var sb = getClient();
  if (!sb) return { error: 'Supabase not configured' };
  try {
    var res = await sb.auth.resend({ type: 'signup', email: email });
    if (res.error) return { error: plain(res.error) };
    return { ok: true };
  } catch (e) { return { error: plain(e) }; }
}

export async function signIn(email, password) {
  var sb = getClient();
  if (!sb) return { error: 'Supabase not configured' };
  try {
    var res = await sb.auth.signInWithPassword({ email: email, password: password });
    if (res.error && /not confirmed/i.test(res.error.message || '')) return { needsConfirm: true };
    if (res.error) return { error: plain(res.error) };
    _user = res.data.user;
    LS.set('account', { email: email, status: 'active', savedAt: Date.now() });
    notify();
    return { user: res.data.user };
  } catch (e) { return { error: plain(e) }; }
}

export async function signOut() {
  var sb = getClient();
  if (sb) {
    try { await sb.auth.signOut(); } catch (e) {}
  }
  _user = null;
  LS.set('account', null);
  notify();
}

export async function updateProfile(data) {
  var sb = getClient();
  if (!sb || !_user) return { error: 'Not signed in' };
  try {
    var res = await sb.auth.updateUser({ data: data });
    if (res.error) return { error: plain(res.error) };
    _user = res.data.user;
    notify();
    return { user: _user };
  } catch (e) { return { error: e.message || 'Update failed' }; }
}

/* Password change. Supabase needs a fresh session for credential updates, so the
   current password is verified first. */
export async function changePassword(currentPw, newPw) {
  var sb = getClient();
  if (!sb || !_user) return { error: 'Not signed in' };
  if (!newPw || String(newPw).length < 6) return { error: 'New password must be at least 6 characters.' };
  try {
    if (currentPw) {
      var re = await sb.auth.signInWithPassword({ email: _user.email, password: currentPw });
      if (re.error) return { error: 'That current password is not right.' };
      _user = re.data.user || _user;
    }
    var res = await sb.auth.updateUser({ password: newPw });
    if (res.error) return { error: plain(res.error) };
    _user = res.data.user || _user;
    notify();
    return { ok: true };
  } catch (e) { return { error: plain(e) }; }
}

/* Forgot password: Supabase emails a link that opens the app signed in, where a
   new password is chosen (js/password.js). */
export async function sendReset(email) {
  var sb = getClient();
  if (!sb) return { error: 'You need to be online for this.' };
  try {
    var res = await sb.auth.resetPasswordForEmail(email, { redirectTo: location.origin + location.pathname.replace(/index\.html$/, '') });
    return res.error ? { error: plain(res.error) } : { ok: true };
  } catch (e) { return { error: plain(e) }; }
}
export async function setNewPassword(pw) {
  var sb = getClient();
  if (!sb || !_user) return { error: 'This link has expired. Ask for a new one.' };
  try {
    var res = await sb.auth.updateUser({ password: pw });
    if (res.error) return { error: plain(res.error) };
    _user = res.data.user || _user;
    LS.set('account', { email: _user.email, status: 'active', savedAt: Date.now() });
    notify();
    return { ok: true };
  } catch (e) { return { error: plain(e) }; }
}

/* Deletes the login itself. Every table refers to the login with "on delete
   cascade", so history, scores and the profile go with it in one step. If the
   server refuses, nothing has been deleted. (SQL: delete_own_account) */
export async function deleteAccount() {
  var sb = getClient();
  if (!sb || !_user) return { error: 'You are not signed in' };
  var failed = 'Your account could not be deleted. Nothing was removed. Try again later.';
  try {
    var res = await sb.rpc('delete_own_account');
    if (res.error) return { error: failed };
  } catch (e) { return { error: failed }; }
  await signOut();
  return { ok: true };
}
