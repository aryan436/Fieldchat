// Sound, vibration and (when the app is in the background) a content-free notification.
let actx;

// Call from a click handler: browsers only allow audio/notifications after a user gesture.
export function warmUp() {
  try {
    actx = actx || new (window.AudioContext || window.webkitAudioContext)();
    if (actx.state === 'suspended') actx.resume();
  } catch {}
  try {
    if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission();
  } catch {}
}

function beep() {
  try {
    if (!actx) return;
    if (actx.state === 'suspended') actx.resume();
    const o = actx.createOscillator();
    const g = actx.createGain();
    o.frequency.value = 880;
    g.gain.value = 0.08;
    o.connect(g);
    g.connect(actx.destination);
    o.start();
    o.stop(actx.currentTime + 0.15);
  } catch {}
}

export function notify({ background }) {
  beep();
  try {
    navigator.vibrate?.([120, 60, 120]);
  } catch {}
  // The notification never contains message content.
  if (background && 'Notification' in window && Notification.permission === 'granted') {
    const opts = { body: 'New message', tag: 'fc-msg', renotify: true };
    navigator.serviceWorker?.ready
      .then((r) => r.showNotification('FieldChat', opts))
      .catch(() => {
        try {
          new Notification('FieldChat', { body: 'New message' });
        } catch {}
      });
  }
}
