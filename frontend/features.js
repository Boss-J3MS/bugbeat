/* ═══════════════════════════════════════════════
   BUGBEAT — features.js
   Feature toggles (Settings → Preferences):
     fixes — "How to fix" hints and corrected lines
     wave  — the rhythm waveform
     sound — music and error sounds
   Each one is saved on this browser and shown as an attribute on <html>
   (present = turned off), so style.css can hide a feature before the page
   is drawn. Loaded in <head>, before the stylesheets.
═══════════════════════════════════════════════ */
(function () {
  var FEATURES = {
    fixes: { key: 'cb-feat-fixes', attr: 'data-hide-fixes' },
    wave:  { key: 'cb-feat-wave',  attr: 'data-hide-wave'  },
    sound: { key: 'cb-feat-sound', attr: 'data-sound-off'  },
  };
  var root = document.documentElement;

  Object.keys(FEATURES).forEach(function (name) {
    var off = false;
    try { off = localStorage.getItem(FEATURES[name].key) === '0'; } catch (e) {}
    if (off) root.setAttribute(FEATURES[name].attr, '');
  });

  // true when the feature is on (the default).
  function get(name) {
    var f = FEATURES[name];
    return !f || !root.hasAttribute(f.attr);
  }

  // Turns a feature on or off, saves it, and tells the page (bb:features).
  function set(name, on) {
    var f = FEATURES[name];
    if (!f) return;
    try { localStorage.setItem(f.key, on ? '1' : '0'); } catch (e) {}
    if (on) root.removeAttribute(f.attr); else root.setAttribute(f.attr, '');
    document.dispatchEvent(new CustomEvent('bb:features', { detail: { name: name, on: !!on } }));
  }

  window.BBFeatures = { get: get, set: set };
})();
