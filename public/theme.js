// Light or dark is decided on this device. Auto switches at 7am and 7pm. Sun follows local sunrise
// and sunset, and only asks for the device location when someone chooses it. Light and Dark are fixed.
// Loaded synchronously in <head> so the right theme is set before the page paints.
(function () {
  var PREF_KEY = 'twt-theme';
  var LOC_KEY = 'twt-location';
  var DAY_MS = 864e5;

  function getPref() {
    var p = localStorage.getItem(PREF_KEY);
    // Anyone who already shared a location under the old Auto (nothing chosen yet) keeps sunrise/sunset.
    if (!p) return getLoc() ? 'sun' : 'auto';
    return p;
  }

  function getLoc() {
    try {
      return JSON.parse(localStorage.getItem(LOC_KEY));
    } catch (e) {
      return null;
    }
  }

  // NOAA's sunrise and sunset approximation. Returns UTC Dates, or a polar flag.
  function sunTimes(date, lat, lng) {
    var rad = Math.PI / 180;
    var y = date.getUTCFullYear();
    var m = date.getUTCMonth();
    var d = date.getUTCDate();
    var base = Date.UTC(y, m, d);
    var doy = Math.floor((base - Date.UTC(y, 0, 0)) / DAY_MS);
    var g = (2 * Math.PI / 365) * (doy - 1);
    var eqtime = 229.18 * (0.000075 + 0.001868 * Math.cos(g) - 0.032077 * Math.sin(g) - 0.014615 * Math.cos(2 * g) - 0.040849 * Math.sin(2 * g));
    var decl = 0.006918 - 0.399912 * Math.cos(g) + 0.070257 * Math.sin(g) - 0.006758 * Math.cos(2 * g) + 0.000907 * Math.sin(2 * g) - 0.002697 * Math.cos(3 * g) + 0.00148 * Math.sin(3 * g);
    var latR = lat * rad;
    var cosHa = Math.cos(90.833 * rad) / (Math.cos(latR) * Math.cos(decl)) - Math.tan(latR) * Math.tan(decl);
    if (cosHa > 1) return { polarNight: true };
    if (cosHa < -1) return { polarDay: true };
    var ha = Math.acos(cosHa) / rad;
    return {
      rise: new Date(base + (720 - 4 * (lng + ha) - eqtime) * 6e4),
      set: new Date(base + (720 - 4 * (lng - ha) - eqtime) * 6e4),
    };
  }

  function isDark(now) {
    var pref = getPref();
    if (pref === 'light' || pref === 'dark') return pref === 'dark';
    var loc = pref === 'sun' ? getLoc() : null;
    if (!loc) return now.getHours() < 7 || now.getHours() >= 19;
    // Sunrise and sunset can fall on a neighbouring UTC day for locations far from Greenwich, so
    // check the days either side. The most recent sunrise or sunset before now decides the theme.
    var events = [];
    for (var k = -1; k <= 1; k++) {
      var t = sunTimes(new Date(now.getTime() + k * DAY_MS), loc.lat, loc.lng);
      if (t.polarDay) return false;
      if (t.polarNight) return true;
      events.push({ at: t.rise, dark: false }, { at: t.set, dark: true });
    }
    events.sort(function (a, b) { return a.at - b.at; });
    var state = !events[0].dark; // before the first event, the opposite of that event
    for (var i = 0; i < events.length; i++) {
      if (events[i].at <= now) state = events[i].dark;
    }
    return state;
  }

  function apply() {
    document.documentElement.dataset.theme = isDark(new Date()) ? 'dark' : 'light';
    document.documentElement.dataset.pref = getPref();
  }

  function save(p) {
    localStorage.setItem(LOC_KEY, JSON.stringify({
      lat: Math.round(p.coords.latitude * 100) / 100,
      lng: Math.round(p.coords.longitude * 100) / 100,
      at: Date.now(),
    }));
    apply();
  }

  // Sun mode needs the device location. Coordinates are rounded and kept only in this browser.
  // `ask` is true only when someone has just chosen Sun, which is what lets the browser prompt.
  // On later visits it refreshes quietly, and only if permission was already given.
  function locate(ask) {
    if (!navigator.geolocation) return;
    var loc = getLoc();
    if (!ask && loc && Date.now() - loc.at < DAY_MS) return;
    var go = function () {
      navigator.geolocation.getCurrentPosition(save, function () { /* refused: 7am to 7pm stays */ }, { maximumAge: DAY_MS, timeout: 10000 });
    };
    if (ask) return go();
    if (navigator.permissions && navigator.permissions.query) {
      navigator.permissions.query({ name: 'geolocation' }).then(function (s) { if (s.state === 'granted') go(); }, function () {});
    }
  }

  function setPref(value) {
    localStorage.setItem(PREF_KEY, value);
    if (value === 'sun') locate(true);
    apply();
  }

  // Typeface set: stored per browser, applied before paint like the theme.
  var TYPES = [
    ['5', 'Teletype'], ['1', 'Broadsheet'], ['2', 'Wood Type'], ['3', 'Tabloid'],
    ['4', 'Editorial'], ['6', 'Fashion Didone'], ['0', 'Chivo (original)']
  ];
  function getType() {
    var v = localStorage.getItem('twt-type');
    return TYPES.some(function (t) { return t[0] === v; }) ? v : '5';
  }
  function setType(v) {
    localStorage.setItem('twt-type', v);
    document.documentElement.dataset.type = v;
  }
  document.documentElement.dataset.type = getType();

  // Reading size: scales story headlines and the article. Stored per browser, applied before paint.
  var SIZES = [0.85, 1, 1.15, 1.3, 1.5, 1.75];
  function getSizeIndex() {
    var i = parseInt(localStorage.getItem('twt-size'), 10);
    return i >= 0 && i < SIZES.length ? i : 1;
  }
  function applySize() {
    document.documentElement.style.setProperty('--ts', String(SIZES[getSizeIndex()]));
  }
  function stepSize(delta) {
    var i = Math.max(0, Math.min(SIZES.length - 1, getSizeIndex() + delta));
    localStorage.setItem('twt-size', String(i));
    applySize();
    return i;
  }
  applySize();

  apply();
  if (getPref() === 'sun') locate(false);
  setInterval(apply, 10 * 60 * 1000);
  window.TWT_THEME = { getPref: getPref, setPref: setPref, apply: apply, types: TYPES, getType: getType, setType: setType, stepSize: stepSize, getSizeIndex: getSizeIndex, sizeCount: SIZES.length };
})();
