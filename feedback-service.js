/**
 * What leaves with the feedback form of the Tesla page (#739). The store (Firestore, collection "feedback") only takes new
 * answers: its rules refuse to read, change or delete one, and ask for a rating from 1 to 5, a category, a date, a message of
 * 2000 characters and an address of 100 at most. Any other field is accepted (rules read on 2026-12-23).
 */
const FeedbackService = (function() {
    const PAGE_VERSION = (/[?&]v=([^&]+)/.exec((document.currentScript && document.currentScript.src) || '') || [])[1] || '';

    /**
     * Send one answer.
     * @param {{rating: number, category: string, message: string, email: string}} answer
     * @returns {Promise<boolean>} true once the store has it. Without internet it waits, and the answer leaves with the network.
     */
    async function submit(answer) {
        try {
            const db = window.FirebaseConfig.getDb();
            if (!db) {
                throw new Error('Firestore not available');
            }
            const added = await db.collection('feedback').add({
                ...answer,

                // Which phone, and how far it got: supportId, appVersion, connectionStep (main.js)
                ...phoneFacts(),
                pageVersion: PAGE_VERSION,

                timestamp: firebase.firestore.FieldValue.serverTimestamp(),
                userAgent: navigator.userAgent,
                screenResolution: `${window.screen.width}x${window.screen.height}`,
                windowSize: `${window.innerWidth}x${window.innerHeight}`,
                language: navigator.language,
                platform: navigator.platform,
                referrer: document.referrer || null,
                url: window.location.href
            });
            console.log('[FeedbackService] Feedback submitted with ID:', added.id);
            return true;
        } catch (error) {
            console.error('[FeedbackService] Error submitting feedback:', error);
            return false;
        }
    }

    /**
     * What the driver still has to give, as keys of lang/.
     */
    function missing(answer) {
        return [
            !answer.rating && 'fb.needStars',
            !answer.category && 'fb.needCategory',
            !answer.message && 'fb.needMessage',
            !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(answer.email) && 'fb.needEmail'
        ].filter(Boolean);
    }

    // Public API
    return {
        submit: submit,
        missing: missing
    };
})();

// Export for global access
window.FeedbackService = FeedbackService;
