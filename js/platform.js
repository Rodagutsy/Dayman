/* Dayman — platform APIs: wake lock + notifications. */

var wakeLock = null;

export function requestWakeLock() {
  if (!('wakeLock' in navigator)) return;
  navigator.wakeLock.request('screen').then(function (s) {
    wakeLock = s;
    s.addEventListener('release', function () { wakeLock = null; });
  }).catch(function () {});
}

export function releaseWakeLock() {
  if (wakeLock) { try { wakeLock.release(); } catch (e) {} wakeLock = null; }
}

export async function askNotify() {
  try {
    if ('Notification' in window && Notification.permission === 'default') await Notification.requestPermission();
  } catch (e) {}
}

// Why alerts cannot be shown: 'off' (not asked or dismissed), 'blocked',
// 'unsupported', or '' when everything is fine.
export function alertProblem() {
  if (!('Notification' in window)) return 'unsupported';
  if (Notification.permission === 'granted') return '';
  return Notification.permission === 'denied' ? 'blocked' : 'off';
}

/* Shows a system notification when the person is not looking at Dayman. Phones
   only allow this through the service worker, so that route comes first. */
export async function notify(title, body) {
  try {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    if (document.visibilityState === 'visible' && document.hasFocus()) return;
    var options = { body: body, icon: 'icons/icon-192.png', badge: 'icons/icon-192.png', tag: 'dayman', renotify: true };
    var reg = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration() : null;
    if (reg && reg.showNotification) await reg.showNotification(title, options);
    else new Notification(title, options);
  } catch (e) {}
}
