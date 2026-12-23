/* Dayman: planning engine. Pure functions with no imports, so the rules can be
   tested on their own: node tests/engine.test.mjs */

export var TECHS = {
  pomodoro: { name: 'Pomodoro', focus: 25, brk: 5, longEvery: 4, longBrk: 15 },
  '5217': { name: '52 / 17', focus: 52, brk: 17, longEvery: 0, longBrk: 0 },
  deep: { name: 'Deep Blocks', focus: 50, brk: 10, longEvery: 0, longBrk: 0 },
  custom: { name: 'Custom', focus: 30, brk: 7, longEvery: 0, longBrk: 0 }
};

/* No focus block may be shorter than this, unless the task itself is. */
var MIN_BLOCK = 10;
function minBlock(tech) { return Math.min(MIN_BLOCK, Math.floor(tech.focus / 2)); }

/* Cut one task into focus blocks of the chosen method's length. A short
   remainder borrows minutes from the block before it (50 + 5 becomes 45 + 10),
   so no block is ever longer than the method and none is a scrap. */
function splitTask(min, tech) {
  var out = [], left = min;
  while (left > 0) { var len = Math.min(tech.focus, left); out.push(len); left -= len; }
  var last = out.length - 1, floor = minBlock(tech);
  if (last > 0 && out[last] < floor) {
    out[last - 1] -= floor - out[last];
    out[last] = floor;
  }
  return out;
}

/* Lay the tasks out in order, following the chosen method:
   - a break comes as soon as the next block would exceed one focus period, so
     short tasks can share a period
   - blocks and breaks keep their real length; spare time stays free
   - work past the budget is left out and reported in `left` (minutes by id) */
export function layoutPlan(tasks, budget, tech) {
  var blocks = [], left = {}, used = 0, run = 0, periods = 0, full = false;
  tasks.forEach(function (t) {
    var chunks = splitTask(t.alloc, tech), placed = 0;
    for (var i = 0; i < chunks.length && !full; i++) {
      var len = chunks[i], brk = null;
      if (run > 0 && run + len > tech.focus) {
        var isLong = !!tech.longEvery && (periods + 1) % tech.longEvery === 0;
        brk = { type: 'break', name: isLong ? 'Long break' : 'Break', min: isLong ? tech.longBrk : tech.brk, long: isLong };
      }
      var room = budget - used - (brk ? brk.min : 0);
      if (len > room) {
        full = true;
        if (room < minBlock(tech)) break;
        len = room;
      }
      if (brk) {
        periods++; run = 0;
        if (brk.min > 0) { blocks.push(brk); used += brk.min; }
      }
      blocks.push({ type: 'focus', taskId: t.id, name: t.name, min: len, plannedMin: len });
      used += len; run += len; placed += len;
    }
    if (placed < t.alloc) left[t.id] = t.alloc - placed;
  });
  tasks.forEach(function (t) {
    var mine = blocks.filter(function (b) { return b.taskId === t.id; });
    mine.forEach(function (b, i) { b.part = i + 1; b.parts = mine.length; });
  });
  return { blocks: blocks, left: left };
}

/* Tasks without a duration share the time equally: the largest equal share
   (in 5 minute steps) for which the whole plan, breaks included, still fits. */
export function shareTime(tasks, budget, tech) {
  var free = tasks.filter(function (t) { return !(t.hinted && t.alloc > 0); });
  if (!free.length) return;
  var share = Math.floor(budget / free.length / 5) * 5;
  for (; share > MIN_BLOCK; share -= 5) {
    free.forEach(function (t) { t.alloc = share; });
    if (!Object.keys(layoutPlan(tasks, budget, tech).left).length) return;
  }
  free.forEach(function (t) { t.alloc = MIN_BLOCK; });
}
