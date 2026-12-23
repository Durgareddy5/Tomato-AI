// The theme before the first paint, so a dark-mode user never sees a white flash.
// A file, not an inline script, so the Content-Security-Policy can stay script-src 'self'.
(function () {
  try {
    var t = localStorage.getItem('tomato-console-theme');
    var dark =
      t === 'dark' || (t !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.classList.toggle('dark', dark);
    document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
  } catch {
    // Storage blocked (private mode, policy): keep the default light theme.
  }
})();
