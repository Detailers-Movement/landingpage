/* Loads a third-party widget script only when its placeholder nears the viewport.
   Markup: <div data-lazy-script="https://example.com/widget.js"></div>
   Keeps heavy embeds (Elfsight reviews) off the main thread during first load and scroll. */
(function () {
  'use strict';

  var loaded = {};

  function load(src) {
    if (loaded[src]) return;
    loaded[src] = true;
    var script = document.createElement('script');
    script.src = src;
    script.async = true;
    document.body.appendChild(script);
  }

  var slots = document.querySelectorAll('[data-lazy-script]');
  if (!slots.length) return;

  if (!('IntersectionObserver' in window)) {
    slots.forEach(function (el) { load(el.getAttribute('data-lazy-script')); });
    return;
  }

  var watch = new IntersectionObserver(function (entries) {
    entries.forEach(function (entry) {
      if (!entry.isIntersecting) return;
      watch.unobserve(entry.target);
      load(entry.target.getAttribute('data-lazy-script'));
    });
  }, { rootMargin: '600px 0px' });

  slots.forEach(function (el) { watch.observe(el); });
})();
