/* Dayman — task and reply parsing. Pure functions, no imports. Task names
   are kept as typed. */

/* Verbs that usually start a new task. "and" only separates two tasks when one
   of these follows it, so "design and develop the site" stays in one piece. */
var VERBS = ('add answer attend book build buy call change charge check clean collect complete cook create cut ' +
  'deliver design develop do draft draw drop edit email exercise fill finalise finalize finish fix follow gather get give go ' +
  'install iron learn make meet message move open order organise organize pack paint pay pick plan post practice practise ' +
  'pray prepare print publish read record register reply research respond return review rewrite run schedule sell send ' +
  'set share shop sign sort start study submit sweep take talk teach test text tidy train translate update upload ' +
  'visit walk wash watch work write').split(' ').join('|');
var AND_TASK = new RegExp('\\s+and\\s+(?=(?:' + VERBS + ')\\b)', 'i');

function splitOnAnd(text) {
  var out = [], rest = text, m;
  while ((m = AND_TASK.exec(rest))) {
    var left = rest.slice(0, m.index);
    // A single word before "and" shares its object with what follows
    // ("review and send the invoice"), so keep that part whole.
    if (!/\S\s+\S/.test(left.trim())) {
      var more = splitOnAnd(rest.slice(m.index + m[0].length));
      more[0] = left + m[0] + more[0];
      return out.concat(more);
    }
    out.push(left);
    rest = rest.slice(m.index + m[0].length);
  }
  out.push(rest);
  return out;
}

export function parseTasks(raw) {
  if (!raw) return [];
  var parts = String(raw)
    .replace(/\r/g, '')
    .split(/\n|,|;|·|•|\b(?:and\s+)?(?:then|after that)\b/gi);
  var out = [];
  parts.forEach(function (part) {
    splitOnAnd(part).forEach(function (p) {
      // list markers only ("-", "2."), never a number that belongs to the task
      var s = p.replace(/^\s*(?:[-–—*]+|\d+[.)](?!\d))\s*/, '').trim();
      s = s.replace(/^and\s+/i, '').replace(/[.\s]+$/, '');
      if (s) out.push(s);
    });
  });
  return out;
}

// ------------------------------------------------ numbers and durations
var ONES = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9 };
var TEENS = { ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19 };
var TENS = { twenty: 20, thirty: 30, forty: 40, fourty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
var alt = function (o) { return Object.keys(o).join('|'); };
var NUM = '(?:\\d+(?:\\.\\d+)?|(?:' + alt(TENS) + ')(?:[\\s-](?:' + alt(ONES) + '))?|' + alt(TEENS) + '|' + alt(ONES) + ')';
var HOUR = '\\s*-?(?:hours?|hrs?|h)(?![a-z])';
var MINUTE = '\\s*-?(?:minutes?|mins?|m)(?![a-z])';

function toNumber(s) {
  s = String(s).toLowerCase();
  if (/^\d/.test(s)) return parseFloat(s);
  if (/^an?$/.test(s)) return 1;
  return s.split(/[\s-]+/).reduce(function (a, w) { return a + (ONES[w] || TEENS[w] || TENS[w] || 0); }, 0);
}

var LEAD = '[-–—(]?\\s*(?:\\b(?:for|about|around|takes?|taking)\\s+)*';
var rx = function (body) { return new RegExp(LEAD + '\\b' + body + '\\s*\\)?', 'i'); };
var DURATIONS = [
  // an hour and a half
  [rx('(' + NUM + '|an)' + HOUR + '\\s+and\\s+a\\s+half\\b'), function (m) { return toNumber(m[1]) * 60 + 30; }],
  // one and a half hours
  [rx('(' + NUM + ')\\s+and\\s+a\\s+half' + HOUR), function (m) { return toNumber(m[1]) * 60 + 30; }],
  [rx('three\\s+quarters\\s+of\\s+an\\s+hour\\b'), function () { return 45; }],
  [rx('(?:a\\s+)?quarter\\s+of\\s+an\\s+hour\\b'), function () { return 15; }],
  [rx('half(?:\\s+an?\\s+|[\\s-])hour\\b'), function () { return 30; }],
  // 1h 30m, 1 hour and 30 minutes, 1h30
  [rx('(' + NUM + '|an)' + HOUR + '\\s*(?:and\\s+)?(' + NUM + ')' + MINUTE), function (m) { return toNumber(m[1]) * 60 + toNumber(m[2]); }],
  [rx('(\\d+)h([0-5]\\d)(?!\\w)'), function (m) { return toNumber(m[1]) * 60 + toNumber(m[2]); }],
  [rx('(' + NUM + '|an)' + HOUR), function (m) { return toNumber(m[1]) * 60; }],
  [rx('(' + NUM + ')' + MINUTE), function (m) { return toNumber(m[1]); }]
];

// Finds a duration in the text: its length in minutes and the text without it.
function readDuration(text) {
  text = String(text || '');
  for (var i = 0; i < DURATIONS.length; i++) {
    var m = DURATIONS[i][0].exec(text);
    if (!m) continue;
    var min = Math.round(DURATIONS[i][1](m));
    if (min > 0) return { min: min, rest: text.slice(0, m.index) + ' ' + text.slice(m.index + m[0].length) };
  }
  return null;
}

export function durationHint(text) {
  var d = readDuration(text);
  return d ? d.min : null;
}

export function cleanName(text) {
  var d = readDuration(text);
  var s = (d ? d.rest : String(text || ''))
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s\-–—:]+|[\s\-–—:]+$/g, '')
    .trim();
  if (!s) s = (text || '').trim();
  return s;
}

// "Meeting at 3pm", "call by 10:30": the planner cannot pin work to the clock.
export function hasClockTime(text) {
  return /\b\d{1,2}(?::\d{2})?\s*[ap]\.?m\b|\b\d{1,2}:\d{2}\b|\b(?:at|by)\s+(?:\d{1,2}\s*$|noon\b|midnight\b)/i.test(text || '');
}

/* Understands the answer to "Are you done, or do you need more time?".
   Amounts of time come first, then "not / almost / nearly", then "done". */
export function parseReply(text) {
  var s = (text || '').toLowerCase().replace(/[\u2018\u2019]/g, "'").trim();
  if (!s) return null;
  var done = /\b(?:done|finished|completed?)\b/.test(s);
  if (done && /\b(?:ago|took)\b/.test(s)) return { kind: 'done' };
  if (/\b(?:don't|do not|no) need (?:any )?(?:more|extra)\b|\bno more (?:time|minutes)\b/.test(s)) return { kind: 'done' };

  var amount = s.replace(/\banother\s+(?=(?:hour|minute)\b)/g, 'one ').replace(/\b(?:more|another|extra)\b/g, ' ').replace(/\s{2,}/g, ' ');
  var n = durationHint(amount);
  if (n === null) {
    var bare = new RegExp('^\\D*?\\b(' + NUM + ')\\b').exec(s);
    var only = new RegExp('^' + NUM + '$').test(s);
    if (bare && (only || /\b(?:more|another|extra|extend|longer|give me|need)\b/.test(s))) n = Math.round(toNumber(bare[1]));
  }
  if (n !== null && n > 0) return { kind: 'extend', min: Math.min(180, n) };

  if (/\b(?:not|never|almost|nearly|half|halfway|yet)\b|n't\b/.test(s)) return { kind: 'extend', min: 5, vague: true };
  if (/\b(?:more|longer|extend|keep going|carry on|continue|still|wait|hold on)\b/.test(s)) return { kind: 'extend', min: 5, vague: true };
  if (!done && /\b(?:move on|moving on|next|skip)\b/.test(s)) return { kind: 'move' }; // says nothing about finished
  if (done || /\b(?:yes|yeah|yep|yup)\b/.test(s)) return { kind: 'done' };
  if (/\b(?:no|nope)\b/.test(s)) return { kind: 'extend', min: 5, vague: true };
  return null;
}
