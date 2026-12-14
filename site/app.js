(function () {
  var buttons = document.querySelectorAll('[data-copy], #copy-cmd');
  var timers = new WeakMap();

  for (var i = 0; i < buttons.length; i++) {
    (function (btn) {
      var hint = btn.querySelector('.hint') || (btn.id === 'copy-cmd' ? document.getElementById('copy-hint') : null);
      var defaultHint = hint ? hint.textContent : 'click to copy';

      btn.addEventListener('click', function () {
        var text = btn.getAttribute('data-copy');
        if (!text) {
          var firstSpan = btn.querySelector('span:not(.hint)');
          text = firstSpan ? firstSpan.textContent : '';
        }
        if (!text) return;

        var done = function () {
          if (!hint) return;
          var activeTimer = timers.get(btn);
          if (activeTimer) clearTimeout(activeTimer);
          hint.textContent = 'copied';
          timers.set(btn, setTimeout(function () {
            hint.textContent = defaultHint;
            timers.delete(btn);
          }, 1500));
        };

        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          navigator.clipboard.writeText(text).then(done, function () {});
        }
      });
    })(buttons[i]);
  }
})();
