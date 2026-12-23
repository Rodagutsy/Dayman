/* Dayman — leaderboard: fetch weekly rankings from Edge Function. */

import { getClient, isConfigured } from './supabase.js';
import { currentUser } from './auth.js';

var _cache = null;
var _cacheTime = 0;
var _cacheUser = null;
var CACHE_TTL = 60000; // 1 minute

export async function fetchLeaderboard(topN) {
  var sb = getClient();
  var user = currentUser();
  if (!sb || !user) return null;

  // Return cached data if fresh enough
  if (_cache && _cacheUser === user.id && (Date.now() - _cacheTime) < CACHE_TTL) return _cache;

  try {
    var res = await sb.functions.invoke('weekly-leaderboard', {
      body: { action: 'leaderboard', userId: user.id, topN: topN || 10 }
    });
    if (res.error) return null;
    _cache = res.data;
    _cacheTime = Date.now();
    _cacheUser = user.id;
    return _cache;
  } catch (e) { return null; }
}

/* The server sends the best players without the current user. Put the user back
   in and number everyone by score; equal scores share a rank. */
export function rankPlayers(lb) {
  var all = (lb.top || []).map(function (r) { return Object.assign({}, r); });
  if (lb.me) all.push(Object.assign({}, lb.me, { isMe: true }));
  all.sort(function (a, b) { return (b.xp || 0) - (a.xp || 0); });
  all.forEach(function (r, i) {
    r.rank = i > 0 && all[i - 1].xp === r.xp ? all[i - 1].rank : i + 1;
  });
  // The user may sit below the players that were sent: use the server's rank.
  all.forEach(function (r) { if (r.isMe && lb.my_rank) r.rank = lb.my_rank; });
  return all;
}

export async function syncLeaderboard() {
  var sb = getClient();
  var user = currentUser();
  if (!sb || !user) return null;

  try {
    var res = await sb.functions.invoke('weekly-leaderboard', {
      body: { action: 'sync', userId: user.id }
    });
    if (res.error) return null;
    _cache = res.data;
    _cacheTime = Date.now();
    _cacheUser = user.id;
    return _cache;
  } catch (e) { return null; }
}

export function clearLeaderboardCache() {
  _cache = null;
  _cacheTime = 0;
}
