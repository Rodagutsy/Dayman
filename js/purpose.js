/* Dayman: what a group is for, and the words each kind of group sees. */

export var PURPOSES = {
  study: {
    label: 'Studying', name: 'For example, 300L Chemistry',
    invite: function (g) { return 'I am studying with Dayman. Join our group, ' + g + ', and let us study at the same time.'; },
    card: 'Study with your friends.',
    title: 'Study together',
    ask: 'What will you study', example: 'Organic chemistry, chapter 4',
    now: 'studying now', here: 'studying together', still: 'Still studying?', rest: 'Rest your eyes',
    end: 'One thing you learned', endMissing: 'Write one thing you learned, even a small one.',
    alert: 'Tell your group one thing you learned.',
    shared: 'What we learned', askLink: 'Ask a question', askThem: function (n) { return 'Ask ' + n; }
  },
  apply: {
    label: 'Applications', name: 'For example, Erasmus applicants',
    invite: function (g) { return 'I am preparing my applications with Dayman. Join our group, ' + g + ', and let us get our documents ready together.'; },
    card: 'Apply with your friends.',
    title: 'Write together',
    ask: 'Which document will you work on', example: 'Second draft of my motivation letter',
    now: 'on their documents now', here: 'working on documents', still: 'Still on your document?', rest: 'Step away from the draft',
    end: 'What is still missing?', endMissing: 'Write one line about your document.',
    alert: 'Tell your group what is still missing.',
    shared: 'What is still missing', askLink: 'Give advice', askThem: function (n) { return 'Help ' + n; }
  },
  work: {
    label: 'Work', name: 'For example, Website team',
    invite: function (g) { return 'I am using Dayman for our work sessions. Join our group, ' + g + ', and let us work at the same time.'; },
    card: 'Work with your team.',
    title: 'Work together',
    ask: 'What will you work on', example: 'Homepage design',
    now: 'working now', here: 'working side by side', still: 'Still working?', rest: 'Leave your desk for a bit',
    end: 'What did you get done?', endMissing: 'Write one line about your part.',
    alert: 'Tell your team what you got done.',
    shared: 'What we got done', askLink: 'Ask a question', askThem: function (n) { return 'Ask ' + n; }
  },
  other: {
    label: 'Something else', name: 'For example, Sunday writers',
    invite: function (g) { return 'I am using Dayman to get things done. Join our group, ' + g + ', and let us do it at the same time.'; },
    card: 'Do it with your friends.',
    title: 'Get it done together',
    ask: 'What will you do', example: 'Plan my January budget',
    now: 'busy now', here: 'at it together', still: 'Still on it?', rest: 'Stand up and stretch',
    end: 'How far did you get?', endMissing: 'Write one line about how far you got.',
    alert: 'Tell your group how far you got.',
    shared: 'How far we got', askLink: 'Reply', askThem: function (n) { return 'Reply to ' + n; }
  }
};
export function words(kind) { return PURPOSES[kind] || PURPOSES.other; }
