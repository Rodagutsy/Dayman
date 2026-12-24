/* Dayman: alerts that arrive while the app is closed or the phone is locked.
   The running plan's upcoming alerts are saved on the server, which sends them
   at the right moment (supabase/functions/send-alerts). Needs an account and
   permission to notify; without them the app still alerts while it is open. */

import { getClient } from './supabase.js';
import { currentUser } from './auth.js';
import { now } from './utils.js';

var _key;            // the server's public key, once known
var _savedFor = null; // the account and device address already registered
var _active = false; // true while the server holds this plan's alerts

function toBytes(base64) {
  var raw = atob((base64 + '==='.slice((base64.length + 3) % 4)).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, function (c) { return c.charCodeAt(0); });
}

function supported() {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window &&
    Notification.permission === 'granted';
}

function sameKey(sub, key) {
  var used = sub.options && sub.options.applicationServerKey;
  if (!used) return true; // the browser does not say
  used = new Uint8Array(used);
  return used.length === key.length && used.every(function (v, i) { return v === key[i]; });
}

// Registers this device for the signed-in account. The latest device wins, so
// alerts go to the one the plan was started on.
async function register(sb, user) {
  if (!_key) {
    var res = await sb.rpc('push_public_key');
    if (res.error || !res.data) return false; // the server side is not set up
    _key = res.data;
  }
  var reg = await navigator.serviceWorker.getRegistration();
  if (!reg) return false;
  var key = toBytes(_key), sub = await reg.pushManager.getSubscription();
  if (sub && !sameKey(sub, key)) { await sub.unsubscribe(); sub = null; }
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  var json = sub.toJSON(), mark = user.id + ' ' + json.endpoint;
  if (_savedFor === mark) return true;
  var up = await sb.from('push_subscriptions').upsert({
    user_id: user.id, endpoint: json.endpoint, keys: json.keys, updated_at: new Date().toISOString()
  }, { onConflict: 'user_id' });
  if (up.error) return false;
  _savedFor = mark;
  return true;
}

// For reminders of group sessions: true when this device will receive them.
export async function registerDevice() {
  var sb = getClient(), user = currentUser();
  try { return !!(sb && user && supported() && await register(sb, user)); } catch (e) { return false; }
}

// alerts: [{ at, title, body }]. An empty list cancels what was saved.
export async function saveAlerts(alerts) {
  var sb = getClient(), user = currentUser();
  if (!sb || !user) { _active = false; return; }
  try {
    if (alerts.length) {
      if (!supported() || !(await register(sb, user))) { _active = false; return; }
    } else if (!_active) return;
    var res = await sb.rpc('save_alerts', { p_alerts: alerts.map(function (a) {
      return { 'in': Math.max(0, Math.round(a.at - now())), title: a.title, body: a.body };
    }) });
    _active = !res.error && alerts.length > 0;
  } catch (e) { _active = false; }
}

// While the server sends the alerts, the app does not send its own as well.
export function alertsActive() { return _active && navigator.onLine !== false; }

// Signing out: this device must not receive the account's alerts any more.
export async function stopAlerts() {
  var sb = getClient(), user = currentUser();
  try {
    if (sb && user) {
      await sb.rpc('save_alerts', { p_alerts: [] });
      await sb.from('push_subscriptions').delete().eq('user_id', user.id);
    }
    var reg = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration() : null;
    var sub = reg && reg.pushManager ? await reg.pushManager.getSubscription() : null;
    if (sub) await sub.unsubscribe();
  } catch (e) {}
  _savedFor = null; _active = false;
}
