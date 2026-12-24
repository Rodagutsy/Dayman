/* Dayman: a question in the app's own style, instead of the browser's box.
   ask({ title, text, yes, no, danger }) resolves to true or false. */

var _box = null, _answer = null;
function build() {
  _box = document.createElement('dialog');
  _box.className = 'ask';
  _box.setAttribute('aria-labelledby', 'ask-title');
  _box.setAttribute('aria-describedby', 'ask-text');
  _box.innerHTML = '<h2 id="ask-title"></h2><p id="ask-text"></p>' +
    '<button class="btn" id="ask-yes" type="button"></button><button class="btn" id="ask-no" type="button"></button>';
  document.body.appendChild(_box);
  _box.querySelector('#ask-yes').addEventListener('click', function () { finish(true); });
  _box.querySelector('#ask-no').addEventListener('click', function () { finish(false); });
  _box.addEventListener('click', function (e) { if (e.target === _box) finish(false); }); // outside the card
  _box.addEventListener('cancel', function (e) { e.preventDefault(); finish(false); });   // Escape or back
}
function finish(yes) {
  if (_box.open) _box.close();
  var done = _answer; _answer = null;
  if (done) done(yes);
}
export function ask(o) {
  if (!window.HTMLDialogElement) return Promise.resolve(window.confirm(o.title + (o.text ? ' ' + o.text : '')));
  if (!_box) build();
  if (_answer) finish(false); // only one question at a time
  _box.querySelector('#ask-title').textContent = o.title;
  _box.querySelector('#ask-text').textContent = o.text || '';
  var yes = _box.querySelector('#ask-yes'), no = _box.querySelector('#ask-no');
  yes.textContent = o.yes;
  yes.className = 'btn ' + (o.danger ? 'stop' : 'primary');
  no.textContent = o.no || 'Go back';
  return new Promise(function (resolve) { _answer = resolve; _box.showModal(); no.focus(); });
}
