// Language of the Tesla page (#669). No framework, no build step.
//
// Which language: the Tesla browser's own (navigator.languages, then navigator.language), which
// follows the language set in the car: 339 feedback reports sent from a Tesla carried 22
// different values (fr, en, en-GB, es, it, pt, de, nl, ro, hu, el...). The phone does not send
// the app's language (discovery answer of 2.8.9), so this works with every phone already out.
// `?lang=xx` forces a language (support, tests, preview). English is the fallback of every key.
//
// Strings: lang/<code>.js, one file per language, each filling window.TAADA_LANG[code].
// lang/en.js is loaded by index.html; this file writes the tag of the chosen language right
// after itself, so both are parsed before main.js runs.
//
// Static text: an element with data-i18n="key" gets the string as innerHTML (strings come from
// our own files only), data-i18n-aria="key" sets aria-label. Dynamic text: TaadaI18n.t(key, vars).
(function () {
    'use strict';
    // Languages that have a file in lang/. Keep in step with the files.
    var AVAILABLE = ['en', 'fr', 'it', 'es', 'de', 'nl', 'pt', 'ro', 'bg', 'pl', 'ar', 'cs', 'da', 'el', 'fi', 'ga', 'no', 'rm', 'sv'];
    var ALIASES = { nb: 'no', nn: 'no' };

    function normalize(tag) {
        if (!tag) return null;
        var base = String(tag).toLowerCase().split(/[-_]/)[0];
        base = ALIASES[base] || base;
        return AVAILABLE.indexOf(base) >= 0 ? base : null;
    }

    function choose() {
        var forced = null;
        try {
            forced = new URLSearchParams(location.search).get('lang');
        } catch (e) { /* very old browser: no override */ }
        if (forced) {
            // An unknown forced code means English, like an unknown car language.
            return normalize(forced) || 'en';
        }
        var list = [];
        if (navigator.languages && navigator.languages.length) list = list.concat(navigator.languages);
        if (navigator.language) list.push(navigator.language);
        for (var i = 0; i < list.length; i++) {
            var code = normalize(list[i]);
            if (code) return code;
        }
        return 'en';
    }

    var lang = choose();
    document.documentElement.lang = lang;

    function table(code) {
        return (window.TAADA_LANG && window.TAADA_LANG[code]) || {};
    }

    function t(key, vars) {
        var s = table(lang)[key];
        if (s == null) s = table('en')[key];
        if (s == null) return key;
        if (vars) {
            s = s.replace(/\{(\w+)\}/g, function (m, name) {
                return Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : m;
            });
        }
        return s;
    }

    function apply(root) {
        root = root || document;
        var nodes = root.querySelectorAll('[data-i18n]');
        for (var i = 0; i < nodes.length; i++) {
            var el = nodes[i];
            var vars = null;
            if (el.getAttribute('data-i18n-email')) vars = { email: el.getAttribute('data-i18n-email') };
            el.innerHTML = t(el.getAttribute('data-i18n'), vars);
            if (lang === 'ar') el.dir = 'auto';
        }
        var aria = root.querySelectorAll('[data-i18n-aria]');
        for (var j = 0; j < aria.length; j++) {
            aria[j].setAttribute('aria-label', t(aria[j].getAttribute('data-i18n-aria')));
        }
    }

    window.TaadaI18n = { lang: lang, t: t, apply: apply };

    if (lang !== 'en') {
        var version = '';
        var self = document.currentScript && document.currentScript.src;
        var m = self && self.match(/[?&]v=([^&]+)/);
        if (m) version = '?v=' + m[1];
        // Parser-blocking on purpose: same-origin, parsed before main.js, no flash of English.
        document.write('<script src="lang/' + lang + '.js' + version + '"><\/script>');
    }
})();
