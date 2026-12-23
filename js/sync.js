/* Dayman — data sync: upload/download all local data to Supabase. */

import { getClient, isConfigured } from './supabase.js';
import { LS } from './utils.js';
import { currentUser } from './auth.js';

var _syncing = false;
var _lastSync = null;
export function isSyncing() { return _syncing; }
export function lastSync() { return _lastSync; }

function collectLocalData() {
  return {
    history: LS.get('history', {}),
    badges: LS.get('badges', []),
    muted: LS.get('muted', false),
    lastInput: LS.get('lastInput', ''),
    draft: LS.get('draft', null),
    profile: LS.get('profile', null)
  };
}

/* When the same day exists on both sides, keep the fuller record. */
function fullerDay(a, b) {
  var keys = ['sessions', 'focus', 'blocksDone'];
  for (var i = 0; i < keys.length; i++) {
    var x = a[keys[i]] || 0, y = b[keys[i]] || 0;
    if (x !== y) return x > y ? a : b;
  }
  return a;
}

export function mergeHistory(local, remote) {
  var out = Object.assign({}, remote || {});
  Object.keys(local || {}).forEach(function (d) {
    out[d] = out[d] ? fullerDay(local[d], out[d]) : local[d];
  });
  return out;
}

/* Bring the cloud copy into this device without losing anything local: days are
   merged by date, badges are combined, and other settings only fill gaps
   unless this device is new to the account. */
function mergeRemoteData(data, newDevice) {
  if (!data) return;
  LS.set('history', mergeHistory(LS.get('history', {}), data.history));
  var badges = LS.get('badges', []) || [];
  (data.badges || []).forEach(function (b) { if (badges.indexOf(b) < 0) badges.push(b); });
  LS.set('badges', badges);
  if (typeof data.muted === 'boolean' && newDevice) LS.set('muted', data.muted);
  if (data.lastInput && !LS.get('lastInput', '')) LS.set('lastInput', data.lastInput);
  if (data.draft && (newDevice || !LS.get('draft', null))) LS.set('draft', data.draft);
  if (data.profile && !LS.get('profile', null)) LS.set('profile', data.profile);
}

/* Local data belongs to one account at a time. If a different account signs in
   on this device, the previous account's data is set aside (and restored when
   it returns) so that merging can never mix two people's history. Work done as
   a guest has no owner yet, so it joins the account that signs in. */
function claimDevice(uid) {
  var owner = LS.get('owner', null);
  if (owner === uid) return false;
  if (owner) {
    LS.set('saved:' + owner, collectLocalData());
    var mine = LS.get('saved:' + uid, null) || {};
    LS.set('history', mine.history || {});
    LS.set('badges', mine.badges || []);
    LS.set('lastInput', mine.lastInput || '');
    LS.set('draft', mine.draft || null);
    LS.set('profile', mine.profile || null);
    LS.set('postponed', []);
    LS.set('saved:' + uid, null);
  }
  LS.set('owner', uid);
  return true;
}

/* Two-way sync: read the cloud copy, merge it in, then save the result. If the
   cloud copy cannot be read, nothing is written, so it is never overwritten
   blindly. Local work simply waits for the next sync. */
export async function syncNow() {
  var sb = getClient(), user = currentUser();
  if (!sb || !user) return false;
  _syncing = true;
  var ok = false;
  try {
    var newDevice = claimDevice(user.id);
    var res = await sb.from('user_data').select('data').eq('user_id', user.id).maybeSingle();
    var still = currentUser();
    if (!res.error && still && still.id === user.id) {
      mergeRemoteData(res.data && res.data.data, newDevice);
      var up = await sb.from('user_data').upsert({
        user_id: user.id, data: collectLocalData(), updated_at: new Date().toISOString()
      }, { onConflict: 'user_id' });
      ok = !up.error;
      if (ok) _lastSync = Date.now();
    }
  } catch (e) { /* offline: try again at the next sync */ }
  _syncing = false;
  return ok;
}

export function exportData() {
  var data = collectLocalData();
  data.exportedAt = new Date().toISOString();
  data.version = '1.0';
  var blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  var url = URL.createObjectURL(blob);
  var a = document.createElement('a');
  a.href = url;
  a.download = 'dayman-data-' + new Date().toISOString().slice(0, 10) + '.json';
  a.click();
  URL.revokeObjectURL(url);
}
