/* Dayman — display identity: the single source of truth for the user's name.
   Guests are "Guest". A new account gets a generated "User ####" name that the
   user can rename from Settings/Profile, and the rename propagates everywhere. */

import { LS } from './utils.js';
import { currentUser, updateProfile } from './auth.js';
import { getClient } from './supabase.js';

export var GUEST_NAME = 'Guest';

var _name = null;
var _listeners = [];

function notify() { _listeners.forEach(function (fn) { try { fn(_name); } catch (e) {} }); }

function generateName() {
  // distinct 4 digit number
  return 'User ' + (1000 + Math.floor(Math.random() * 9000));
}

function storedName() {
  var p = LS.get('profile', null);
  return (p && p.name) ? String(p.name) : null;
}

// Mirror to Supabase so the leaderboard shows the same name. A rename stays
// marked as pending until the server has it, so an offline rename is not lost.
async function pushToServer(name) {
  var u = currentUser(), sb = getClient();
  if (!u || !sb || !name) return;
  try {
    var res = await sb.from('profiles').upsert({ id: u.id, display_name: name });
    if (res.error) return;
    var p = LS.get('profile', null);
    if (p && p.name === name && p.pending) { delete p.pending; LS.set('profile', p); }
    await updateProfile({ display_name: name });
  } catch (e) { /* offline: stays pending */ }
}

/* The name saved on the account: '' when it has none, null when unreachable. */
async function serverName(u) {
  try {
    var res = await getClient().from('profiles').select('display_name').eq('id', u.id).maybeSingle();
    if (res.error) return null;
    return (res.data && res.data.display_name) || '';
  } catch (e) { return null; }
}

/* Give every signed-in user a name, and guests "Guest". Call after initAuth and
   after syncing. The account's saved name wins; a name is only generated for an
   account that really has none. */
export async function ensureIdentity() {
  var u = currentUser();
  if (!u) {
    _name = storedName() || GUEST_NAME;
    return _name;
  }
  var p = LS.get('profile', null) || {};
  var saved = (p.name && p.pending) ? '' : await serverName(u);
  if (saved === null) {
    // Server unreachable: show what we have, but save and send nothing.
    _name = p.name || GUEST_NAME;
    return _name;
  }
  if (saved) {
    p.name = saved;
    LS.set('profile', p);
    _name = saved;
    return _name;
  }
  if (!p.name) p.name = generateName();
  p.pending = true;
  LS.set('profile', p);
  _name = p.name;
  pushToServer(_name);
  return _name;
}

export function displayName() {
  if (_name) return _name;
  var u = currentUser();
  _name = storedName() || (u ? generateName() : GUEST_NAME);
  return _name;
}

export function avatarInitial() {
  var n = displayName();
  return (n || GUEST_NAME).charAt(0).toUpperCase();
}

export function setDisplayName(name) {
  var v = String(name || '').trim().slice(0, 40);
  if (!v) return false;
  var p = LS.get('profile', null) || {};
  p.name = v;
  if (currentUser()) p.pending = true;
  LS.set('profile', p);
  _name = v;
  pushToServer(v);
  notify();
  return true;
}

export function onIdentityChange(fn) { _listeners.push(fn); }

// Called on sign-out / cleared data so the next read starts from scratch.
export function resetIdentity() {
  _name = null;
  notify();
}
