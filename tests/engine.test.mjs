/* Checks the planning engine. Run from the project folder: node tests/engine.test.mjs */
import { readFileSync } from 'node:fs';
const src = readFileSync(new URL('../js/engine.js', import.meta.url), 'utf8');
const { TECHS, layoutPlan, shareTime } = await import('data:text/javascript;base64,' + Buffer.from(src).toString('base64'));

const custom = (focus, brk) => ({ name: 'Custom', focus, brk, longEvery: 0, longBrk: 0 });
let plans = 0; const failures = [];

function check(minutes, budget, tech, label) {
  // minutes: a number is a stated duration, null means the task shares the free time
  const tasks = minutes.map((m, i) => ({ id: 't' + i, name: 'Task ' + i, alloc: m || 0, hinted: m !== null }));
  shareTime(tasks, budget, tech);
  const { blocks, left } = layoutPlan(tasks, budget, tech);
  const fail = (why) => failures.push(`${label} [${minutes}] in ${budget}: ${why}  ` + blocks.map((b) => (b.type === 'break' ? '~' : '') + b.min).join(' '));
  plans++;
  if (blocks.reduce((a, b) => a + b.min, 0) > budget) fail('longer than the budget');
  let run = 0, periods = 0;
  blocks.forEach((b, i) => {
    if (b.type === 'break') {
      periods++; run = 0;
      const want = tech.longEvery && periods % tech.longEvery === 0 ? tech.longBrk : tech.brk;
      if (b.min !== want) fail('a break has the wrong length');
      if (!blocks[i + 1] || blocks[i + 1].type === 'break') fail('a break has no work after it');
      return;
    }
    if (b.min > tech.focus) fail('a block is longer than the method allows');
    run += b.min;
    if (tech.brk > 0 && run > tech.focus) fail('a break is missing');
    const task = tasks.find((t) => t.id === b.taskId);
    if (b.min < Math.min(10, Math.floor(tech.focus / 2), task.alloc)) fail('a block is a scrap');
  });
  tasks.forEach((t) => {
    const mine = blocks.filter((b) => b.taskId === t.id);
    if (mine.reduce((a, b) => a + b.min, 0) + (left[t.id] || 0) !== t.alloc) fail('task minutes do not add up');
    if (mine.some((b, i) => b.part !== i + 1 || b.parts !== mine.length)) fail('block numbering is wrong');
  });
  return { tasks, blocks, left };
}

// The 108 plans from the review: 6 task lists x 6 budgets x 3 plan types.
const lists = [[null, null], [null, null, null, null], [60, 30], [120, 60, 45], [20, 20], [null]];
for (const id of ['pomodoro', '5217', 'deep'])
  for (const list of lists)
    for (const budget of [60, 120, 180, 240, 360, 480]) check(list, budget, TECHS[id], id);
const reviewed = plans;

// Wider sweep: every slider budget, odd durations and custom timings.
const odd = [[5], [10, 5, 7], [55, 55, 55], [51, null], [120, 120], [90, null, 13], Array(12).fill(null), [500, null]];
for (const tech of [...['pomodoro', '5217', 'deep'].map((k) => TECHS[k]), custom(40, 12), custom(20, 0), custom(5, 5), custom(180, 60)])
  for (const list of odd)
    for (let budget = 15; budget <= 1440; budget += 35) check(list, budget, tech, tech.name);

console.log(`${plans} plans checked (${reviewed} from the review), ${failures.length} failures`);
failures.slice(0, 20).forEach((f) => console.log(' - ' + f));
process.exit(failures.length ? 1 : 0);
