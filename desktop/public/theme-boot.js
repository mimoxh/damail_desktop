// Match upstream web/index.html pre-paint theme boot without inline script so strict CSP (`script-src 'self'`) applies cleanly.
(function () {
  var mode = null;
  try {
    mode = localStorage.getItem('damail.theme');
  } catch (_e) {}
  var dark =
    mode === 'dark' ||
    (mode !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
  document.documentElement.style.backgroundColor = dark ? '#1A1D24' : '#F0F4FA';
  try {
    var accent = localStorage.getItem('damail.accent');
    if (/^#[0-9a-f]{6}$/i.test(accent || '')) {
      document.documentElement.style.setProperty('--mh-accent', accent);
    }
    var radiusMap = { none: 0, small: 0.6, large: 1.4 };
    var radius = radiusMap[localStorage.getItem('damail.radius') || ''];
    if (radius !== undefined) {
      document.documentElement.style.setProperty('--mh-r', String(radius));
    }
    var border = localStorage.getItem('damail.border');
    document.documentElement.dataset.border =
      border === 'soft' || border === 'strong' ? border : 'normal';
    var locale = localStorage.getItem('damail.locale');
    document.documentElement.lang =
      locale === 'en' || locale === 'zh-CN'
        ? locale
        : /^zh/i.test(navigator.language)
          ? 'zh-CN'
          : 'en';
    var size = localStorage.getItem('damail.size');
    document.documentElement.dataset.size =
      size === 'small' || size === 'large' ? size : 'middle';
    document.documentElement.dataset.glass =
      localStorage.getItem('damail.glass') === 'off' ? 'off' : 'on';
    document.documentElement.dataset.motion =
      localStorage.getItem('damail.motion') === 'off' ? 'off' : 'on';
  } catch (_e) {}
})();
