/* Quote form for every landing page.
 *
 * Put one line where the form should appear:
 *   <div data-quote-form data-service="Ceramic Coating" data-phone="(913) 555-0100"></div>
 *
 * Optional attributes:
 *   data-intro    text above the fields
 *   data-button   submit button label        (default "Get My Free Quote")
 *   data-thanks   text after a successful send
 *
 * The lead is posted as JSON to the Cloudflare Worker, which creates the contact in GoHighLevel.
 * No API token lives here: the Worker holds it.
 */
(function () {
  'use strict';

  // Filled in by `npm run setup` after the Worker is deployed.
  var WORKER_URL = '';

  var LOCAL = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
  var ENDPOINT = (LOCAL ? 'http://localhost:8787' : WORKER_URL) + '/submit';
  var TIMEOUT_MS = 15000;

  var MESSAGES = {
    name: 'Please enter your name.',
    phone: 'Please enter a phone number with at least 10 digits.',
    email: 'Please enter a valid email address.',
  };

  var FIELDS = [
    { name: 'name', label: 'Full name', type: 'text', autocomplete: 'name', placeholder: 'Your full name', required: true },
    { name: 'phone', label: 'Phone number', type: 'tel', autocomplete: 'tel', placeholder: '(000) 000-0000', required: true },
    { name: 'email', label: 'Email address', type: 'email', autocomplete: 'email', placeholder: 'you@example.com', required: true },
    { name: 'year_make_model', label: 'Year / Make / Model', type: 'text', placeholder: 'e.g. 2024 Toyota RAV4' },
    { name: 'zip_code', label: 'ZIP code', type: 'text', autocomplete: 'postal-code', placeholder: 'e.g. 66215', inputmode: 'numeric', maxlength: 10 },
    { name: 'preferred_date', label: 'Preferred date', type: 'date' },
  ];

  var uid = 0;

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  // ---------- Render ----------

  function fieldHtml(f, prefix) {
    var id = prefix + '-' + f.name;
    var attrs = [
      'class="ldp-qf__input"',
      'id="' + id + '"',
      'name="' + f.name + '"',
      'type="' + f.type + '"',
      f.autocomplete ? 'autocomplete="' + f.autocomplete + '"' : '',
      f.placeholder ? 'placeholder="' + esc(f.placeholder) + '"' : '',
      f.inputmode ? 'inputmode="' + f.inputmode + '"' : '',
      f.maxlength ? 'maxlength="' + f.maxlength + '"' : '',
      f.required ? 'required aria-describedby="' + id + '-err"' : '',
    ].filter(Boolean).join(' ');
    return (
      '<div class="ldp-qf__field">' +
      '<label class="ldp-qf__label" for="' + id + '">' + f.label + (f.required ? '' : ' <small>(optional)</small>') + '</label>' +
      '<input ' + attrs + '>' +
      (f.required ? '<p class="ldp-qf__error" id="' + id + '-err" hidden></p>' : '') +
      '</div>'
    );
  }

  function render(box) {
    var prefix = 'qf' + ++uid;
    var d = box.dataset;
    var phone = (d.phone || '').trim();
    var tel = phone.replace(/[^\d+]/g, '');

    box.classList.add('ldp-qf');
    box.innerHTML =
      '<form class="ldp-qf__form" novalidate>' +
      (d.intro ? '<p class="ldp-qf__intro">' + esc(d.intro) + '</p>' : '') +
      '<div class="ldp-qf__grid">' + FIELDS.map(function (f) { return fieldHtml(f, prefix); }).join('') + '</div>' +
      // Honeypot: hidden from people, bots fill it in and the Worker drops the request.
      '<div class="ldp-qf__hp" aria-hidden="true"><label for="' + prefix + '-website">Leave this empty</label>' +
      '<input id="' + prefix + '-website" name="website" tabindex="-1" autocomplete="off"></div>' +
      '<button class="ldp-qf__submit" type="submit">' + esc(d.button || 'Get My Free Quote') + '</button>' +
      '<p class="ldp-qf__status" role="alert"></p>' +
      (phone ? '<p class="ldp-qf__foot">Prefer to talk? <a href="tel:' + esc(tel) + '">' + esc(phone) + '</a></p>' : '') +
      '</form>' +
      '<div class="ldp-qf__done" tabindex="-1" hidden>' +
      '<p class="ldp-qf__done-title">Thanks<span data-qf-name></span>!</p>' +
      '<p class="ldp-qf__intro">' + esc(d.thanks || "We got your request. We'll call or text you shortly.") + '</p>' +
      '</div>';

    initForm(box.querySelector('form'), d.service || 'General', phone);
  }

  // ---------- Validation ----------

  function fieldError(input) {
    var value = input.value.trim();
    if (input.name === 'phone') return value.replace(/\D/g, '').length >= 10 ? '' : MESSAGES.phone;
    if (input.required && !value) return MESSAGES[input.name] || 'This field is required.';
    if (input.type === 'email' && value && !input.validity.valid) return MESSAGES.email;
    return '';
  }

  function showError(input, message) {
    var box = document.getElementById(input.id + '-err');
    input.setAttribute('aria-invalid', message ? 'true' : 'false');
    if (box) {
      box.textContent = message;
      box.hidden = !message;
    }
  }

  function validate(form) {
    var first = null;
    Array.prototype.forEach.call(form.querySelectorAll('.ldp-qf__input'), function (input) {
      var message = fieldError(input);
      showError(input, message);
      if (message && !first) first = input;
    });
    if (first) first.focus();
    return !first;
  }

  // ---------- Send ----------

  // Landing page = its folder in sites/, e.g. /repo/paint-correction/ -> "paint-correction".
  function landingPage() {
    var parts = location.pathname.replace(/index\.html$/, '').split('/').filter(Boolean);
    return parts[parts.length - 1] || '';
  }

  function post(data) {
    if (!LOCAL && !WORKER_URL) return Promise.reject(new Error('WORKER_URL is empty: run `npm run setup`'));
    var ctrl = 'AbortController' in window ? new AbortController() : null;
    var timer = ctrl && setTimeout(function () { ctrl.abort(); }, TIMEOUT_MS);
    return fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
      signal: ctrl ? ctrl.signal : undefined,
    })
      .then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (body) {
          if (!res.ok || !body.ok) throw new Error(body.error || 'HTTP ' + res.status);
          return body;
        });
      })
      .finally(function () { if (timer) clearTimeout(timer); });
  }

  function showDone(form, name) {
    var done = form.parentNode.querySelector('.ldp-qf__done');
    var first = (name || '').split(/\s+/)[0];
    done.querySelector('[data-qf-name]').textContent = first ? ', ' + first : '';
    form.hidden = true;
    done.hidden = false;
    done.focus();
  }

  // Conversion event for the tracking code in <head> (npm run tracking). Does nothing without it.
  function trackLead(service) {
    try {
      (window.dataLayer = window.dataLayer || []).push({ event: 'quote_form_submit', service: service, landing_page: landingPage() });
      if (typeof window.gtag === 'function') window.gtag('event', 'generate_lead', { service: service });
      if (typeof window.fbq === 'function') window.fbq('track', 'Lead', { content_name: service });
    } catch (e) {
      // Tracking must never break the form.
    }
  }

  function initForm(form, service, phone) {
    var btn = form.querySelector('.ldp-qf__submit');
    var status = form.querySelector('.ldp-qf__status');
    var label = btn.textContent;

    // Preferred date can't be in the past.
    var now = new Date();
    now.setMinutes(now.getMinutes() - now.getTimezoneOffset());
    form.elements.preferred_date.min = now.toISOString().slice(0, 10);

    // Clear a field's error as soon as it becomes valid.
    form.addEventListener('input', function (e) {
      if (e.target.getAttribute('aria-invalid') === 'true' && !fieldError(e.target)) showError(e.target, '');
    });

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      if (btn.disabled || !validate(form)) return;

      var data = {};
      new FormData(form).forEach(function (value, key) { data[key] = String(value).trim(); });
      data.services = [service];
      data.landing_page = landingPage();

      btn.disabled = true;
      btn.textContent = 'Sending…';
      status.textContent = '';

      post(data)
        .then(function () {
          showDone(form, data.name);
          trackLead(service);
        })
        .catch(function (err) {
          console.error('[quote-form]', err);
          status.textContent =
            "Sorry, we couldn't send your request. Please try again" + (phone ? ' or call ' + phone : '') + '.';
        })
        .finally(function () {
          btn.disabled = false;
          btn.textContent = label;
        });
    });
  }

  Array.prototype.forEach.call(document.querySelectorAll('[data-quote-form]'), render);
})();
