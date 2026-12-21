// The button that starts Android Auto's head unit server from the car (#667).
//
// Before the first picture the page sits at step 2. It used to guess, with a timer, that the server on
// the phone was off, and to show five manual steps. A phone with #667 says where the server stands
// (text message server_state on the video socket, PageState in the app) and does what the button asks.
// An older phone says nothing: manages() stays false and main.js keeps its timer and its guide.
//
// A word this page does not know is treated like silence, so the app can add states later.
(function () {
    'use strict';

    // text: key of the sentence. button: key of its label. guide: the manual steps are open at once.
    // busy: the phone is at it. phone: the driver has something to do on the phone.
    const VIEWS = {
        off: { text: 'srv.off', button: 'srv.offButton' },
        starting: { text: 'srv.starting', busy: true },
        answer: { text: 'srv.answer', phone: true },
        locked: { text: 'srv.locked', phone: true },
        ask: { text: 'srv.ask', button: 'srv.askButton' },
        asked: { text: 'srv.asked', button: 'srv.askedButton', phone: true },
        failed: { text: 'srv.failed', button: 'srv.failedButton', guide: true },
        manual: { guide: true }
    };
    // The phone answers a press at once, or after the 3 s it leaves Android to bring its service back.
    const NO_ANSWER_MS = 8000;
    // The request is on the phone: time to find it before it can be sent again.
    const ASK_AGAIN_MS = 15000;

    /**
     * @param {object} o
     * @param {(key: string) => string} o.t   sentence in the page's language
     * @param {() => void} o.press            asks the phone to start the server
     * @param {(step: object) => void} o.report  telemetry: shown, pressed, picture
     * @param {() => void} o.onChange         the phone's word changed: main.js shows step 2 again
     */
    function create(o) {
        const panel = document.getElementById('server-panel');
        const textEl = document.getElementById('server-text');
        const button = document.getElementById('server-start');
        const manual = document.getElementById('server-manual');
        const guide = document.getElementById('headunit-server-message');

        let said = null;           // the phone's last word
        let local = null;          // what a press shows until the phone answers it
        let visible = false;       // step 2 is on the screen
        let manualOpen = false;    // the driver asked for the manual steps
        let shownAt = 0, pressedAt = 0, askedAt = 0, pictureSent = false;
        let answerTimer = null, askTimer = null;
        const reported = {};

        const state = () => local || said;

        /** The phone told where the server stands, off or on its way: no timer, no guess. */
        function manages() {
            return !!(panel && VIEWS[state()]);
        }

        function render() {
            clearTimeout(askTimer);
            if (!panel) return;
            document.body.classList.remove('server-says', 'server-waits');
            if (!visible || !manages()) {
                panel.style.display = 'none';
                return;
            }
            const now = state(), view = VIEWS[now];
            document.body.classList.add('server-says');
            panel.style.display = view.text ? 'flex' : 'none';
            panel.dataset.state = now;
            if (view.text) textEl.innerHTML = o.t(view.text);
            button.style.display = view.button ? '' : 'none';
            if (view.button) button.innerHTML = o.t(view.button);
            const wait = now === 'asked' ? askedAt + ASK_AGAIN_MS - Date.now() : 0;
            button.disabled = wait > 0;
            if (wait > 0) askTimer = setTimeout(render, wait);

            const guideOpen = !!view.guide || manualOpen;
            guide.style.display = guideOpen ? 'block' : 'none';
            manual.style.display = view.guide || view.busy ? 'none' : '';
            manual.innerHTML = o.t(manualOpen ? 'srv.manualHide' : 'srv.manual');
            // The driver's turn: no spinner. The plain guide keeps it, the page connects by itself.
            document.body.classList.toggle('server-waits', !!(view.button || view.phone));

            if (view.button && !reported[now]) {
                reported[now] = true;
                if (!shownAt) shownAt = Date.now();
                report('shown');
            }
        }

        function report(step) {
            const ev = { kind: 'server_button', step: step, state: state() || 'on' };
            if (shownAt) ev.ms_since_shown = Date.now() - shownAt;
            if (pressedAt) ev.ms_since_pressed = Date.now() - pressedAt;
            o.report(ev);
        }

        function onPress() {
            const now = state();
            if (local || !VIEWS[now] || !VIEWS[now].button || button.disabled) return;
            report('pressed');
            pressedAt = Date.now();
            const asks = now === 'ask' || now === 'asked';
            if (asks) askedAt = pressedAt;
            local = asks ? 'asked' : 'starting';
            clearTimeout(answerTimer);
            answerTimer = setTimeout(() => {      // the link is gone, or the phone had enough presses
                local = null;
                said = 'failed';
                render();
            }, NO_ANSWER_MS);
            o.press();
            render();
        }

        if (button) button.addEventListener('click', onPress);
        if (manual) manual.addEventListener('click', () => { manualOpen = !manualOpen; render(); });

        return {
            manages: manages,
            /** Word from the phone, or null when the link is lost: it will say again. */
            onPhone(word) {
                clearTimeout(answerTimer);
                local = null;
                said = word;
                if (word === 'asked' && !askedAt) askedAt = Date.now();
                o.onChange();
            },
            /** Step 2 comes on the screen, or leaves it. @returns manages() */
            show(atStep2) {
                visible = atStep2;
                render();
                return manages();
            },
            /** The first picture: how long it took, for a driver who was offered the button. */
            onPicture() {
                if (shownAt && !pictureSent) {
                    pictureSent = true;
                    report('picture');
                }
                shownAt = pressedAt = 0;
            }
        };
    }

    window.TaadaServerButton = { create: create };
})();
