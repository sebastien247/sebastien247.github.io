/**
 * The way into the feedback form, bottom right of the page (#323, #739).
 *
 * The full pop-up asks once a month at most. The other times a small button takes its place, with nothing to read: a driver
 * with something to say always finds the form. Both leave the picture after 10 s; as long as there is no picture the button
 * stays. styles.css hides them where the update card (#302) or the server button (#667) speaks: that driver was not asked.
 */
const FeedbackSnackbar = (function() {
    const SHOW_AFTER_MS = 2000;
    const LEAVE_AFTER_MS = 10000;
    const ASK_EVERY_MS = 30 * 24 * 60 * 60 * 1000;
    const ASKED_KEY = 'feedback_asked_at';

    let element = null;
    let hasPicture = false; // the first picture of Android Auto came
    let hadItsTime = false; // the 10 s are over

    function mayAsk() {
        try {
            return Date.now() - (Number(localStorage.getItem(ASKED_KEY)) || 0) > ASK_EVERY_MS;
        } catch (e) {
            return false; // the browser keeps nothing: it would ask at every opening
        }
    }

    function remember() {
        try { localStorage.setItem(ASKED_KEY, String(Date.now())); } catch (e) { /* storage blocked: never asked */ }
    }

    const isAsking = () => !element.classList.contains('feedback-snackbar-small');
    const hasItsPlace = () => element.getClientRects().length > 0;

    /** The driver was asked: from now on, the small button. */
    function shrink() {
        if (isAsking() && hasItsPlace()) remember();
        element.classList.add('feedback-snackbar-small');
    }

    function leave() {
        element.classList.remove('feedback-snackbar-visible');
    }

    function create() {
        const t = window.TaadaI18n.t;
        element = document.createElement('div');
        element.id = 'feedback-snackbar';
        element.className = 'feedback-snackbar';
        element.dir = window.TaadaI18n.lang === 'ar' ? 'rtl' : 'ltr';
        element.classList.toggle('feedback-snackbar-small', !mayAsk());
        element.innerHTML = `
            <div class="feedback-snackbar-text">
                <span class="feedback-snackbar-title">${t('fb.ask')}</span>
                <span class="feedback-snackbar-subtitle">${t('fb.askText')}</span>
            </div>
            <button class="feedback-snackbar-btn feedback-snackbar-btn-primary" id="feedback-snackbar-open" aria-label="${t('fb.open')}">
                <svg xmlns="http://www.w3.org/2000/svg" width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 11.5a8.4 8.4 0 0 1-12 7.6L3 21l1.9-6A8.4 8.4 0 1 1 21 11.5z"></path></svg>
                <span>${t('fb.open')}</span>
            </button>
            <button class="feedback-snackbar-btn feedback-snackbar-btn-dismiss" id="feedback-snackbar-dismiss" aria-label="${t('fb.close')}">
                <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
            </button>
        `;
        document.body.appendChild(element);

        // Prevent touch events from bubbling to the body (which handles Android Auto stream interactions)
        // Only stopping touch events because main.js only listens to touch events.
        ['touchstart', 'touchmove', 'touchend', 'touchcancel'].forEach(eventType => {
            element.addEventListener(eventType, (e) => {
                e.stopPropagation();
            }, { passive: false });
        });

        document.getElementById('feedback-snackbar-open').addEventListener('click', () => {
            shrink();
            window.FeedbackDialog.open();
        });
        document.getElementById('feedback-snackbar-dismiss').addEventListener('click', () => {
            remember();
            leave();
        });
    }

    function show() {
        if (element) return;
        create();
        requestAnimationFrame(() => {
            element.classList.add('feedback-snackbar-visible');
        });
        setTimeout(() => {
            shrink();
            hadItsTime = true;
            if (hasPicture) leave();
        }, LEAVE_AFTER_MS);
    }

    /** main.js: the first picture of Android Auto is on the screen. */
    function onPicture() {
        hasPicture = true;
        if (hadItsTime) leave();
    }

    document.addEventListener('DOMContentLoaded', () => setTimeout(show, SHOW_AFTER_MS));

    // Public API
    return {
        show: show,
        onPicture: onPicture
    };
})();

// Export for global access
window.FeedbackSnackbar = FeedbackSnackbar;
