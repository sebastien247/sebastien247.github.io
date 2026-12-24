/**
 * The feedback form of the Tesla page: stars, subject, message, address (#739).
 *
 * One answer leaves once, whatever the number of taps, and the thank-you takes the place of the form. The words are those of
 * lang/ (fb.*), in the language of the car.
 */
const FeedbackDialog = (function() {
    // The store keeps these words, the driver reads fb.<word>.
    const CATEGORIES = { bug: '🐛', feature: '💡', performance: '⚡', ui: '🎨', general: '💬' };
    // Without internet the store never answers: it waits, and the message leaves when the network is back.
    const SLOW_MS = 10000;

    const t = (key) => window.TaadaI18n.t(key);
    const byId = (id) => document.getElementById(id);

    let dialogElement = null;
    let isOpen = false;
    let isSending = false;
    let currentRating = 0;

    const STAR = '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 24 24" fill="currentColor"><path d="M12 17.27L18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z"/></svg>';

    /**
     * Create the dialog HTML element
     */
    function createDialog() {
        if (dialogElement) return;

        const stars = [1, 2, 3, 4, 5].map((n) => `
            <button type="button" class="feedback-star" data-rating="${n}" aria-label="${n}/5">${STAR}</button>
        `).join('');
        const categories = Object.keys(CATEGORIES).map((name) => `
            <div class="feedback-radio-option">
                <input type="radio" name="feedback-category" id="cat-${name}" value="${name}" class="feedback-radio-input">
                <label for="cat-${name}" class="feedback-radio-label">${CATEGORIES[name]} ${t('fb.' + name)}</label>
            </div>
        `).join('');

        const dialog = document.createElement('div');
        dialog.id = 'feedback-dialog';
        dialog.className = 'feedback-dialog-overlay';
        dialog.dir = window.TaadaI18n.lang === 'ar' ? 'rtl' : 'ltr';
        // novalidate: the missing things are named by the page, in the words of lang/, not by the browser.
        dialog.innerHTML = `
            <div class="feedback-dialog" role="dialog" aria-labelledby="feedback-dialog-title" aria-modal="true">
                <div class="feedback-dialog-header">
                    <h2 id="feedback-dialog-title">${t('fb.title')}</h2>
                    <button class="feedback-dialog-close" id="feedback-dialog-close" aria-label="${t('fb.close')}">
                        <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
                    </button>
                </div>

                <form id="feedback-form" class="feedback-dialog-form" novalidate>
                    <div class="feedback-form-left-col">
                        <div class="feedback-form-group">
                            <label class="feedback-form-label">${t('fb.rate')}</label>
                            <div class="feedback-star-rating" id="feedback-star-rating">${stars}</div>
                        </div>
                        <div class="feedback-form-group">
                            <label class="feedback-form-label">${t('fb.category')}</label>
                            <div class="feedback-category-group">${categories}</div>
                        </div>
                    </div>

                    <div class="feedback-form-right-col">
                        <div class="feedback-form-group">
                            <label class="feedback-form-label" for="feedback-message">${t('fb.message')}</label>
                            <textarea id="feedback-message" class="feedback-form-textarea" rows="3" maxlength="2000"></textarea>
                            <span class="feedback-char-count" id="feedback-char-count" dir="ltr">0 / 2000</span>
                        </div>
                        <div class="feedback-form-group">
                            <label class="feedback-form-label" for="feedback-email">${t('fb.email')}</label>
                            <input type="email" id="feedback-email" class="feedback-form-input" placeholder="name@email.com" maxlength="100" dir="ltr">
                        </div>
                    </div>

                    <div class="feedback-form-error" id="feedback-form-error" role="alert" hidden></div>

                    <div class="feedback-form-actions">
                        <button type="button" class="feedback-btn feedback-btn-secondary" id="feedback-cancel">${t('fb.cancel')}</button>
                        <button type="submit" class="feedback-btn feedback-btn-primary" id="feedback-submit">
                            <span class="feedback-btn-text">${t('fb.send')}</span>
                            <span class="feedback-btn-loading"><span class="feedback-spinner"></span>${t('fb.sending')}</span>
                        </button>
                    </div>
                </form>

                <div class="feedback-dialog-success" id="feedback-success" role="status">
                    <div class="feedback-success-icon"><svg xmlns="http://www.w3.org/2000/svg" width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg></div>
                    <h3>${t('fb.thanks')}</h3>
                    <p>${t('fb.thanksText')}</p>
                    <button class="feedback-btn feedback-btn-primary" id="feedback-success-close">${t('fb.close')}</button>
                </div>
            </div>
        `;

        document.body.appendChild(dialog);
        dialogElement = dialog;
        byId('feedback-message').placeholder = t('fb.messageHint');

        // Prevent touch events from bubbling to the body
        // Only stopping touch events because main.js only listens to touch events.
        // Letting mouse/click events bubble ensures native form elements (like <select>) work correctly.
        ['touchstart', 'touchmove', 'touchend', 'touchcancel'].forEach(eventType => {
            dialog.addEventListener(eventType, (e) => {
                e.stopPropagation();
            }, { passive: false });
        });

        attachEventListeners();
    }

    /**
     * Attach event listeners to dialog elements
     */
    function attachEventListeners() {
        byId('feedback-dialog-close').addEventListener('click', close);
        byId('feedback-cancel').addEventListener('click', close);
        byId('feedback-success-close').addEventListener('click', close);

        // Click outside to close
        dialogElement.addEventListener('click', function(e) {
            if (e.target === dialogElement) {
                close();
            }
        });

        // Escape key to close
        document.addEventListener('keydown', function(e) {
            if (e.key === 'Escape' && isOpen) {
                close();
            }
        });

        dialogElement.querySelectorAll('.feedback-star').forEach(star => {
            const rating = Number(star.dataset.rating);
            star.addEventListener('click', () => setRating(rating));
            star.addEventListener('mouseenter', () => highlightStars(rating));
        });
        byId('feedback-star-rating').addEventListener('mouseleave', () => highlightStars(currentRating));

        byId('feedback-message').addEventListener('input', updateCharCount);
        byId('feedback-form').addEventListener('submit', handleSubmit);
    }

    /**
     * Set the rating value
     */
    function setRating(rating) {
        currentRating = rating;
        highlightStars(rating);
    }

    /**
     * Highlight stars up to the given rating
     */
    function highlightStars(rating) {
        dialogElement.querySelectorAll('.feedback-star').forEach((star, index) => {
            star.classList.toggle('active', index < rating);
        });
    }

    /**
     * Update character count display
     */
    function updateCharCount() {
        byId('feedback-char-count').textContent = `${byId('feedback-message').value.length} / 2000`;
    }

    /**
     * Say something above the buttons; an empty text takes it away
     */
    function say(text) {
        byId('feedback-form-error').textContent = text;
        byId('feedback-form-error').hidden = !text;
    }

    /**
     * Send the answer, or name what is missing
     */
    async function handleSubmit(e) {
        e.preventDefault();
        if (isSending) return;

        const subject = dialogElement.querySelector('input[name="feedback-category"]:checked');
        const answer = {
            rating: currentRating,
            category: subject ? subject.value : '',
            message: byId('feedback-message').value.trim(),
            email: byId('feedback-email').value.trim()
        };
        const missing = window.FeedbackService.missing(answer);
        say(missing.map(t).join(' '));
        if (missing.length) return;

        setSending(true);
        const slow = setTimeout(() => say(t('fb.slow')), SLOW_MS);
        const left = await window.FeedbackService.submit(answer);
        clearTimeout(slow);
        setSending(false);
        if (left) {
            resetForm(); // nothing left to send twice behind the thank-you
            dialogElement.classList.add('feedback-is-sent');
        } else {
            say(t('fb.failed'));
        }
    }

    /**
     * The button waits with the answer
     */
    function setSending(sending) {
        isSending = sending;
        byId('feedback-submit').disabled = sending;
        dialogElement.classList.toggle('feedback-is-sending', sending);
    }

    /**
     * Reset form to initial state
     */
    function resetForm() {
        byId('feedback-form').reset();
        dialogElement.classList.remove('feedback-is-sent');
        setRating(0);
        updateCharCount();
        say('');
    }

    /**
     * Open the dialog
     */
    function open() {
        if (isOpen) return;

        createDialog();
        // Closed while an answer was leaving: it is shown again as it stands, or a second one would leave.
        if (!isSending) resetForm();

        requestAnimationFrame(() => {
            dialogElement.classList.add('feedback-dialog-open');
        });

        isOpen = true;
        document.body.style.overflow = 'hidden'; // Prevent background scroll

        console.log('[FeedbackDialog] Opened');
    }

    /**
     * Close the dialog
     */
    function close() {
        if (!isOpen || !dialogElement) return;

        dialogElement.classList.remove('feedback-dialog-open');
        isOpen = false;
        document.body.style.overflow = ''; // Restore scroll

        console.log('[FeedbackDialog] Closed');
    }

    // Public API
    return {
        open: open,
        close: close,
        isOpen: function() { return isOpen; }
    };
})();

// Export for global access
window.FeedbackDialog = FeedbackDialog;
