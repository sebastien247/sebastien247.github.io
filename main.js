// Cache-busting : lit le "?v=N" depuis l'URL de CE script (defini dans
// index.html) et le propage au worker, qui le repropagera a ses importScripts.
// => un seul endroit a bumper pour tout invalider : la version dans index.html.
// Si le script est charge sans "?v=", ASSET_VERSION vaut "" (comportement
// identique a avant : aucune regression).
const ASSET_VERSION = (function () {
    try {
        const scriptSrc = document.currentScript && document.currentScript.src;
        const v = scriptSrc ? new URL(scriptSrc).searchParams.get('v') : null;
        return v ? ('?v=' + v) : '';
    } catch (e) {
        return '';
    }
})();
const demuxDecodeWorker = new Worker("./async_decoder.js" + ASSET_VERSION),
    logElement = document.getElementById('log'),
    warningElement = document.getElementById('warning'),
    canvasElement = document.querySelector('canvas'),
    bodyElement = document.querySelector('body'),
    waitingMessageElement = document.getElementById('waiting-message'),
    errorOverlay = document.getElementById('error-overlay'),
    errorMessage = document.getElementById('error-message'),
    errorReloadButton = document.getElementById('error-reload'),
    // F8: report the REAL capability — hardcoded true made the phone size the
    // stream for a hardware decoder even when the worker falls back to Broadway.
    supportedWebCodec = (typeof VideoDecoder !== 'undefined'),
    DEFAULT_HTTPS_PORT = 8081,
    MAX_PORT_RETRIES = 5,
    // First build that advertises aaHeadunitServerRequired on the FIRST discovery
    // answer. Earlier builds only wrote it on the reconnect answer, which the browser
    // never reads, so on those a false flag proves nothing about the phone.
    AA_FLAG_TRUSTED_BUILD = 83,
    STEP2_HUS_FLAGGED_MS = 6000,
    STEP2_HUS_UNTRUSTED_MS = 8000,
    STEP2_GENERIC_MS = 20000,
    // #686: "look at your phone", later than the guide at 6 s: a regular driver's picture comes first.
    STEP2_PHONE_MS = 8000,
    STEP2_FALLBACK_MS = 45000;

let zoom = Math.max(1, window.innerHeight / 1080),
    appVersion = 0,
    offscreen = null,
    forcedRefreshCounter = 0,
    debug = false,
    usebt = true,
    width,
    height,
    widthMargin,
    heightMargin,
    controller,
    socket,
    port,
    drageventCounter=0,
    videoFrameReceived = false,
    cachedCanvasRect = null, // R5a: canvas rect cache, invalidated on resize/updateCanvasSize
    timeoutId,
    isServerShuttingDown = false, // 🚨 Flag pour éviter les actions en double lors du shutdown
    step2TimeoutId = null,
    step2Since = 0, // the driver waits at 2/3 since then, reconnects included (#353)
    serverWord = null, // the phone's last word on the head unit server, kept when the link drops
    step2FallbackTimeoutId = null,
    // Set from the phone's discovery response: true when the installed Android Auto
    // (>= 17.4) can only start through its developer head unit server.
    aaHeadunitServerRequired = false,
    isWaitingForReload = false, // 🚨 Flag pour indiquer qu'on attend la connexion pour recharger
    reloadWait = null, // #354: the pending wait for internet, {cancellable, cancel}; one at a time
    supportId = '', // #426: from the phone's session_info message, quoted on the waiting screen
    clientEventsEnabled = false, // the phone turns CLIENT_EVENT into PostHog events (discovery flag)
    connectionStep = 0,
    serverOn = false; // #667: the phone says that Android Auto's head unit server is on

// #377: how long the picture may stay frozen behind the discreet badge before the
// full waiting screen. The worker closes the socket after 8 s of silence and the
// first retry comes 2 s after the close. On the real phone (f99be7d9, 01/12) a 10 s
// outage brought the picture back about 3 s after the link: 15 s lets that retry
// succeed without the screen (12 s flashed it for a second), and a real outage still
// gets it. A first retry that fails escalates at once.
const OVERLAY_ESCALATE_MS = 15000;
// An unstable link (a few seconds down, a moment up, again and again) must not restart the
// count above at each returning picture: the silence only counts as over once the picture
// has held this long. Until then the next stall keeps the first silence as its origin, and
// a waiting screen already up stays up.
const RECOVERY_CONFIRM_MS = 5000;
const stallBadge = document.getElementById('stall-badge');
const errorCodeElement = document.getElementById('error-code');
const errorSubtitleElement = document.getElementById('error-subtitle');
/** Text of the page in the car's language (#669, i18n.js); the key itself if i18n.js is absent. */
function tr(key, vars) {
    return window.TaadaI18n ? window.TaadaI18n.t(key, vars) : key;
}

// #667: absent when a cached index.html does not load it.
const serverButton = window.TaadaServerButton ? window.TaadaServerButton.create({
    t: tr,
    press: () => demuxDecodeWorker.postMessage({action: 'START_HEADUNIT_SERVER'}),
    report: (event) => sendClientEvent(event),
    onChange: () => {
        if (connectionStep === 2 && !videoFrameReceived) {
            updateConnectionProgress(2, document.getElementById('connection-status-text').textContent);
        }
    }
}) : null;

// Worker progress texts are English; shown through their key.
const PROGRESS_KEYS = {
    '2/3 - Socket connected, waiting for stream...': 'status.socketConnected',
    '3/3 - First frame received!': 'status.firstFrame'
};

const DEFAULT_ERROR_SUBTITLE = tr('overlay.subtitle');
let escalateTimer = null;
let recoveryConfirmTimer = null;
let escalationDue = false; // the 15 s ran out while a returned picture was still on probation
let overlayShownAt = 0;
let overlayCause = '';
let lastLossReason = '';
let lastLossAttempt = 0;

let lastLossFamily = 'CL';

function connectionLostCode() {
    return 'Code ' + lastLossFamily + '-' + lastLossAttempt
        + (supportId ? ' \u00b7 ID ' + supportId : '');
}

function showStallBadge() {
    // Never over a full-screen state of any kind (waiting screen, no internet, worker crash).
    const overlayUp = errorOverlay && errorOverlay.style.display !== 'none';
    if (stallBadge && overlayShownAt === 0 && !overlayUp) {
        stallBadge.style.display = 'flex';
    }
}

/** Waiting screen OVERLAY_ESCALATE_MS after the silence began, unless the picture is back first. */
function armEscalation(silentSince) {
    if (escalateTimer || overlayShownAt !== 0) {
        return;
    }
    const wait = Math.max(0, OVERLAY_ESCALATE_MS - (Date.now() - silentSince));
    escalateTimer = setTimeout(() => {
        escalateTimer = null;
        if (recoveryConfirmTimer) {
            // The picture is on screen right now: no screen over it, but the next stall
            // inside the probation gets it at once.
            escalationDue = true;
            return;
        }
        escalateConnectionLost('timeout');
    }, wait);
}

function hideStallBadge() {
    if (stallBadge) {
        stallBadge.style.display = 'none';
    }
}

/** Badge to full waiting screen, once the outage is long or a retry failed. */
function escalateConnectionLost(cause) {
    if (escalateTimer) {
        clearTimeout(escalateTimer);
        escalateTimer = null;
    }
    // A reload owed for another reason (no internet, worker crash) has its own text.
    if (isServerShuttingDown || isWaitingForReload || reloadWait || overlayShownAt !== 0) {
        return;
    }
    hideStallBadge();
    overlayShownAt = Date.now();
    overlayCause = cause;
    showErrorOverlay(tr('overlay.waitingPhone'), false, {
        subtitle: tr('overlay.reconnectsAlone'),
        code: connectionLostCode() + (debug ? ' \u00b7 ' + lastLossReason : ''),
        waiting: true
    });
}

/** The same, its waiting screen included, unless a reload is owed (that screen has its own text). */
function closeConnectionLostUi() {
    const ourScreen = overlayShownAt !== 0;
    clearConnectionLostUi();
    if (ourScreen && !reloadWait) hideErrorOverlay();
}

/** The picture is back: drop the badge and the waiting screen, report how long it showed. */
function clearConnectionLostUi() {
    if (escalateTimer) {
        clearTimeout(escalateTimer);
        escalateTimer = null;
    }
    if (recoveryConfirmTimer) {
        clearTimeout(recoveryConfirmTimer);
        recoveryConfirmTimer = null;
    }
    escalationDue = false;
    hideStallBadge();
    if (overlayShownAt !== 0) {
        // Only to a phone that asked: with a cached older worker the message would reach
        // the phone as an unknown action.
        if (clientEventsEnabled) {
            demuxDecodeWorker.postMessage({action: 'CLIENT_EVENT', event: {
                kind: 'overlay', duration_ms: Date.now() - overlayShownAt, cause: overlayCause,
                family: lastLossFamily, attempts: lastLossAttempt
            }});
        }
        overlayShownAt = 0;
    }
}

// #557: picture freezes. The worker detects them (async_decoder.js, checkFreeze); this
// side adds what the driver had on screen and relays the record to the phone, which
// turns it into a stream_freeze PostHog event. A freeze still running when the page goes
// away (the driver reloads, or reloadWhenOnline does) is kept in localStorage and sent by
// the next page, as ended by a reload: that is the case the measure exists for.
const PENDING_FREEZE_KEY = 'taada_pending_freeze';
const PENDING_FREEZE_MAX_AGE_MS = 10 * 60 * 1000;
const FREEZE_SCREEN_RANK = { none: 0, badge: 1, waiting: 2 };
let freezeScreen = 'none'; // the most visible state shown during the freeze in progress
let autoReloading = false; // reloadWhenOnline is reloading the page (not the driver)

/** The freeze the previous page left behind, ready to send, or null. Read once at load. */
let reloadedFreeze = (() => {
    try {
        const raw = localStorage.getItem(PENDING_FREEZE_KEY);
        localStorage.removeItem(PENDING_FREEZE_KEY);
        const r = raw ? JSON.parse(raw) : null;
        if (!r || !(Date.now() - r.at < PENDING_FREEZE_MAX_AGE_MS)) {
            return null;
        }
        r.duration_ms = r.at - r.since;
        delete r.since;
        delete r.at;
        return r;
    } catch (e) {
        return null;
    }
})();

function currentFreezeScreen() {
    if ((errorOverlay && errorOverlay.style.display === 'flex') || overlayShownAt !== 0) {
        return 'waiting';
    }
    return stallBadge && stallBadge.style.display === 'flex' ? 'badge' : 'none';
}

function sendClientEvent(event) {
    // Only to a phone that asked: an older phone would get an unknown action.
    if (clientEventsEnabled) {
        demuxDecodeWorker.postMessage({action: 'CLIENT_EVENT', event: event});
    }
}

/** One freeze message from the worker: in progress (1 Hz) or ended. */
function onPictureFreeze(f) {
    const screen = currentFreezeScreen();
    if (FREEZE_SCREEN_RANK[screen] > FREEZE_SCREEN_RANK[freezeScreen]) {
        freezeScreen = screen;
    }
    const record = {
        kind: 'freeze', duration_ms: f.durationMs, cause: f.cause, decoder: f.decoder, b1: f.b1,
        screen: freezeScreen, frames_rx: f.rx, frames_decoded: f.dec, frames_unpainted: f.unpainted,
        page_uptime_ms: Math.round(performance.now())
    };
    try {
        if (f.active) {
            record.since = f.since;
            record.at = Date.now();
            localStorage.setItem(PENDING_FREEZE_KEY, JSON.stringify(record));
            return;
        }
        localStorage.removeItem(PENDING_FREEZE_KEY);
    } catch (e) { /* storage full or blocked: the live report below still goes */ }
    if (f.active) {
        return;
    }
    freezeScreen = 'none';
    record.ended_by = f.endedBy;
    sendClientEvent(record);
}

// The page is going away with a freeze still on screen: stamp when it ended and why.
window.addEventListener('pagehide', () => {
    try {
        const raw = localStorage.getItem(PENDING_FREEZE_KEY);
        if (raw) {
            const r = JSON.parse(raw);
            // The worker refreshes the record every second. An older one means it stopped
            // (phone shutdown screen, dead worker): the freeze ended there, not at this exit.
            if (Date.now() - r.at < 2500) {
                r.at = Date.now();
                r.page_uptime_ms = Math.round(performance.now());
            }
            r.ended_by = autoReloading ? 'auto_reload' : 'reload';
            localStorage.setItem(PENDING_FREEZE_KEY, JSON.stringify(r));
        }
    } catch (e) { /* nothing to keep */ }
});

canvasElement.style.display = "none";

/**
 * 🚨 NOUVEAU: Affiche un message d'erreur dans l'overlay permanent
 * @param {string} message - Le message à afficher
 * @param {boolean} withReload - show the Reload button (states only a reload can leave)
 */
function showErrorOverlay(message, withReload = false, opts = {}) {
    if (errorOverlay && errorMessage) {
        errorMessage.textContent = message;
        // #426: a calm screen. The subtitle says what happens next; the code is what
        // a driver quotes to support. Both default to the generic text / nothing.
        if (errorSubtitleElement) {
            errorSubtitleElement.textContent = opts.subtitle || DEFAULT_ERROR_SUBTITLE;
        }
        if (errorCodeElement) {
            errorCodeElement.textContent = opts.code || '';
            errorCodeElement.style.display = opts.code ? 'block' : 'none';
        }
        errorOverlay.classList.toggle('is-waiting', opts.waiting === true);
        hideStallBadge();
        if (errorReloadButton) {
            errorReloadButton.style.display = withReload ? "inline-block" : "none";
        }
        // The feedback snackbar (bottom right, z-index 10000, 10 s after each load) sits
        // above this overlay and covered the button on a 773x601 window. With a button
        // to press, the overlay goes above it.
        errorOverlay.style.zIndex = withReload ? "10001" : "";
        errorOverlay.style.display = "flex";
    } else {
        console.error('Error overlay elements not found');
    }
}

// #302: the version of TaaDa that Google Play serves to everybody. tools/release/page-version.mjs writes the file, and
// it is checked against Google Play before the page goes out. Absent or unreadable: nothing is said.
const latestVersion = fetch('latest-version.json', { cache: 'no-cache' })
    .then((answer) => answer.json()).then((latest) => Number(latest.versionCode)).catch(() => NaN);
const UPDATE_SEEN_KEY = 'showupdate';
const UPDATE_NOTICE_MS = 12000;

/**
 * Tells an older phone, once per version, that Google Play has a newer TaaDa. Never an alert(): the picture waited for
 * the driver's tap (measured: bench/browser/test-update-notice.js).
 */
function showUpdateNotice(build, latest) {
    const notice = document.getElementById('update-notice');
    let seen = 0;
    try { seen = parseInt(localStorage.getItem(UPDATE_SEEN_KEY)) || 0; } catch (e) { /* storage blocked: said at each visit */ }
    if (!notice || !(build < latest) || seen >= latest) return;
    notice.style.display = 'flex';
    bodyElement.classList.add('update-says'); // no feedback pop-up during this visit, it has the same place
    setTimeout(() => {
        notice.style.display = 'none';
        // Only now: a visit cut short says it again.
        try { localStorage.setItem(UPDATE_SEEN_KEY, latest); } catch (e) { /* storage blocked */ }
    }, UPDATE_NOTICE_MS);
}

// #739: "it does not work" is written when the phone does not answer: the support then needs the last phone of this car.
const LAST_SUPPORT_ID_KEY = 'last_support_id';

/** What the feedback form sends along (feedback-service.js): the phone, its build, and the step reached, from 0 to 3. */
function phoneFacts() {
    let id = supportId;
    try { id = id || localStorage.getItem(LAST_SUPPORT_ID_KEY) || ''; } catch (e) { /* storage blocked */ }
    return { supportId: id, appVersion: appVersion ? String(appVersion) : '', connectionStep: connectionStep };
}

// #681: the end of the free session, announced by the phone just before it stops its servers.
const demoEndElement = document.getElementById('demo-end');
// The phone stops its servers right after the message: reconnecting sooner would reach a server
// about to close.
const DEMO_END_RECONNECT_MS = 3000;
let demoEndTimer = null;

/**
 * Shows the end of the free session and waits, without a reload, for the phone to come back
 * (subscribed, or a new free session): a reload with internet would replace this screen by the
 * home page, and without internet by the browser's error page.
 */
function onDemoEnded() {
    if (waitingMessageElement) {
        waitingMessageElement.style.display = "none";
    }
    if (demoEndElement) {
        demoEndElement.style.display = "flex";
    } else {
        showErrorOverlay(tr('demo.title'));
    }
    clearTimeout(demoEndTimer);
    demoEndTimer = setTimeout(() => {
        demoEndTimer = null;
        // The same local reconnect as a phone restart without internet (#354).
        isServerShuttingDown = false;
        demuxDecodeWorker.postMessage({action: 'RECONNECT_LOCAL'});
    }, DEMO_END_RECONNECT_MS);
}

/** A picture came back: the phone is running again. */
function hideDemoEnd() {
    if (demoEndElement && demoEndElement.style.display !== 'none') {
        demoEndElement.style.display = 'none';
    }
}

/**
 * 🚨 NOUVEAU: Cache l'overlay d'erreur
 */
function hideErrorOverlay() {
    if (errorOverlay) {
        errorOverlay.style.display = "none";
    }
}

// The Reload button of the error overlay. It never navigates blindly: the page is
// hosted on the internet, so a reload without coverage would replace it with the
// browser's own error page. reloadWhenOnline reloads now if app.taada.top answers,
// otherwise as soon as it does.
if (errorReloadButton) {
    // Once a stream has been shown, the body's touch handlers call preventDefault
    // (touches go to Android Auto), which would swallow this click. Today the button
    // only shows for a worker that never loaded (no stream yet); this keeps it alive
    // for any later caller.
    ['touchstart', 'touchmove', 'touchend', 'touchcancel'].forEach((type) => {
        errorReloadButton.addEventListener(type, (e) => e.stopPropagation(), { passive: true });
    });
    errorReloadButton.addEventListener('click', () => {
        showErrorOverlay(tr('overlay.reloading'));
        reloadWhenOnline('manual reload');
    });
}

// F2 (audit 2026-07-07): a Worker that never loads (importScripts failing on a
// flaky car network, Decoder.js is 290 KB) previously died SILENTLY: no watchdogs,
// no reconnect, the UI parked on "2/3" forever and only a manual reload
// recovered. Reload (when online) up to twice per tab session; a third crash
// is deterministic, so surface it instead of reload-looping.
// An `error` event AFTER the worker loaded is different: an uncaught exception in
// one of its handlers, which the worker survives (its sockets, timers and watchdogs
// keep running). Reloading for it would interrupt a healthy stream, and without
// internet park it behind an overlay, so it is only logged, as production does.
const WORKER_CRASH_KEY = 'taada_worker_crashes';
let workerLoaded = false;
let workerErrorCount = 0;
demuxDecodeWorker.addEventListener('message', function onWorkerReady(e) {
    if (e.data && e.data.workerReady) {
        workerLoaded = true;
        demuxDecodeWorker.removeEventListener('message', onWorkerReady);
    }
});
demuxDecodeWorker.addEventListener('error', (e) => {
    const detail = (e && e.message) ? e.message
        : ('script error' + (e && e.filename ? ' @ ' + e.filename + ':' + (e.lineno || '?') : ''));
    if (workerLoaded) {
        // Three, then one in fifty: a throw on every frame would flood the log ring
        // and its localStorage write.
        workerErrorCount++;
        if (workerErrorCount <= 3 || workerErrorCount % 50 === 0) {
            appendDebugLog({ ts: Date.now(), msg: '[worker-error] #' + workerErrorCount + ' ' + detail });
        }
        return;
    }
    appendDebugLog({ ts: Date.now(), msg: '[worker-crash] ' + detail });
    onEngineFailure(detail);
});

/**
 * No picture can come out of this page as it is: the worker never loaded, no canvas context, or a
 * canvas already given away. Only a new page helps, and not for ever (see WORKER_CRASH_KEY).
 */
function onEngineFailure(detail) {
    // Without sessionStorage nothing can be counted: no automatic reload at all,
    // rather than a reload loop.
    let crashes = 3;
    try {
        const counted = parseInt(sessionStorage.getItem(WORKER_CRASH_KEY) || '0', 10) + 1;
        sessionStorage.setItem(WORKER_CRASH_KEY, String(counted));
        crashes = counted; // only once the write went through: a read-only storage would count 1 forever
    } catch (err) { /* storage unavailable */ }
    if (crashes <= 2) {
        reloadWhenOnline('engine failed: ' + detail);
    } else {
        // The overlay cannot scroll: keep the text short enough for the Reload button
        // to stay on a 773x601 window.
        showErrorOverlay(tr('overlay.engineFailed', { detail: String(detail).slice(0, 120) }), true);
    }
}

/**
 * Vérifie si le serveur est accessible
 * @returns {Promise<boolean>} True si le serveur est accessible
 */
async function checkServerReachability() {
    try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 3000);

        // Essayer de ping le serveur principal
        // no-store: Chromium can answer a HEAD from a cached GET of the same URL
        // (GitHub Pages sends max-age=600), which would say "online" in a car that
        // lost coverage minutes ago, and the reload would land on an error page.
        const response = await fetch(`https://app.taada.top`, {
            method: 'HEAD',
            cache: 'no-store',
            signal: controller.signal
        });

        clearTimeout(timeoutId);
        return response.ok;
    } catch (error) {
        console.log('Server not reachable:', error.message);
        return false;
    }
}

/**
 * Attend que la connexion internet revienne
 * @param {string} message - Overlay text shown while waiting
 * @param {boolean} cancellable - true when the reload is optional: the stream itself can
 *        resume first (#354). false when only a reload can repair the page.
 * @param {string} reason - why the reload is wanted, kept on the wait
 * @returns {Promise<boolean>} true once internet is back, false when the wait was cancelled
 */
function waitForConnection(message, cancellable, reason) {
    return new Promise((resolve) => {
        console.log('Waiting for internet connection...');
        showErrorOverlay(message);

        let checkInterval;
        let isChecking = false;
        let done = false;
        const wait = { cancellable: cancellable, reason: reason, message: message, cancel: () => finish(false) };
        const finish = (online) => {
            if (done) return;
            done = true;
            clearInterval(checkInterval);
            window.removeEventListener('online', checkConnection);
            if (reloadWait === wait) reloadWait = null;
            resolve(online);
        };

        // Fonction pour vérifier la connexion
        const checkConnection = async () => {
            // Éviter les vérifications concurrentes
            if (isChecking || done) return;
            isChecking = true;

            console.log('Checking connection... navigator.onLine =', navigator.onLine);

            if (navigator.onLine) {
                const isReachable = await checkServerReachability();
                console.log('Server reachable:', isReachable);

                if (isReachable && !done) {
                    // Connexion rétablie !
                    showErrorOverlay(tr('overlay.restored'));
                    finish(true);
                }
            }

            isChecking = false;
        };

        reloadWait = wait;

        // Vérifier périodiquement toutes les 2 secondes
        checkInterval = setInterval(checkConnection, 2000);

        // Écouter aussi l'événement 'online' du navigateur pour réagir rapidement
        window.addEventListener('online', checkConnection);

        // Faire une première vérification immédiate
        checkConnection();
    });
}

/**
 * Recharge la page seulement quand internet est disponible
 * Attend si nécessaire que la connexion revienne
 * @param {string} reason - Raison du rechargement (pour les logs)
 * @param {boolean} reconnectLocally - #354: the phone only restarted its service, so
 *        the stream can come back without a reload. With no internet the worker is told
 *        to reconnect to the phone (the stream is local), and the first video frame
 *        cancels the pending reload. With internet nothing changes: the page reloads.
 */
async function reloadWhenOnline(reason = 'Unknown', reconnectLocally = false) {
    console.log(`Reload requested: ${reason}`);

    // 🚨 Marquer qu'on est en attente de reload
    isWaitingForReload = true;

    // Vérifier d'abord si nous sommes en ligne
    if (navigator.onLine) {
        // Faire un ping réel au serveur pour confirmer
        const isReachable = await checkServerReachability();

        if (isReachable) {
            console.log('Internet available, reloading page');
            autoReloading = true;
            location.reload();
            return;
        }
    }

    // Pas de connexion ou serveur injoignable, attendre
    console.log('No connection or server unreachable, waiting...');
    if (reconnectLocally) {
        isServerShuttingDown = false;
        demuxDecodeWorker.postMessage({action: 'RECONNECT_LOCAL'});
        // A wait is already polling, for an earlier shutdown or for a reload that is
        // owed anyway (worker crash, GL freeze): it covers this shutdown too. Put its
        // own text back over "Server disconnected. Checking connection...".
        if (reloadWait) {
            showErrorOverlay(reloadWait.message);
            return;
        }
    } else if (reloadWait) {
        // Only a reload repairs this one. An identical wait is already running, or an
        // optional one (shutdown) is: replace that one so no video frame can cancel it.
        if (!reloadWait.cancellable) return;
        reloadWait.cancel();
    }

    const online = await waitForConnection(
        reconnectLocally ? tr('overlay.phoneDisconnected') : tr('overlay.noInternet'),
        reconnectLocally, reason);
    if (!online) return;

    // Une fois la connexion rétablie, attendre 1 seconde puis recharger
    setTimeout(() => {
        console.log('Connection restored, reloading page');
        autoReloading = true;
        location.reload();
    }, 1000);
}

/**
 * Updates the connection progress indicator with step-by-step status
 * @param {number} step - Current step (1, 2, or 3)
 * @param {string} message - Status message to display
 */
function updateConnectionProgress(step, message) {
    const statusText = document.getElementById('connection-status-text');
    const stepElements = {
        1: document.getElementById('step-1'),
        2: document.getElementById('step-2'),
        3: document.getElementById('step-3')
    };

    if (statusText) {
        statusText.textContent = message;
    }

    // Update step indicators
    for (let i = 1; i <= 3; i++) {
        const stepElement = stepElements[i];
        if (!stepElement) continue;

        if (i < step) {
            // Previous steps are completed
            stepElement.classList.remove('active');
            stepElement.classList.add('completed');
        } else if (i === step) {
            // Current step is active
            stepElement.classList.remove('completed');
            stepElement.classList.add('active');
        } else {
            // Future steps are inactive
            stepElement.classList.remove('active', 'completed');
        }
    }

    // Troubleshoot message logic for step 2
    const troubleshootEl = document.getElementById('troubleshoot-message');
    const husEl = document.getElementById('headunit-server-message');
    const phoneHintEl = document.getElementById('phone-hint');
    // On Android Auto >= 17.4 the generic advice ("clear the cache", "restart your
    // phone") is simply wrong and step 2 will never clear on its own, so show the
    // head unit server instructions instead, and show them fast: a driver staring at a
    // frozen screen for 20 s has already given up.
    // The flag is only ever set true for Android Auto >= 17.4, so a TRUE flag is
    // trustworthy on any build. A FALSE flag is not: builds older than
    // AA_FLAG_TRUSTED_BUILD wrote the field on the reconnect answer only, never on the
    // first one the browser reads. Android Auto 17.4 is the dominant cause of a stalled
    // step 2 today, so on those builds lead with the head unit guide and hand the
    // generic advice back only if the driver is still stuck much later.
    if (step2TimeoutId) {
        clearTimeout(step2TimeoutId);
        step2TimeoutId = null;
    }
    if (step2FallbackTimeoutId) {
        clearTimeout(step2FallbackTimeoutId);
        step2FallbackTimeoutId = null;
    }
    if (troubleshootEl) troubleshootEl.style.display = 'none';
    if (husEl) husEl.style.display = 'none';
    if (phoneHintEl) phoneHintEl.style.display = 'none';

    connectionStep = step;
    if (step !== 2) step2Since = 0;
    // #667: a phone that says where the server stands leaves nothing to guess.
    const phoneSays = !!serverButton && serverButton.show(step === 2);
    if (step === 2 && !phoneSays && (husEl || troubleshootEl)) {
        // Not from the last connection: a page that reconnects every few seconds would never give its advice.
        if (step2Since === 0) step2Since = Date.now();
        // Re-read the state on every tick instead of deciding once at scheduling time:
        // aaHeadunitServerRequired and appVersion both land in the discovery handler,
        // and this makes the choice independent of which runs first.
        const tick = () => {
            step2TimeoutId = null;
            const flagged = aaHeadunitServerRequired === true;
            const trusted = appVersion >= AA_FLAG_TRUSTED_BUILD;
            // The guide turns the server on: never for a phone that says it is on already.
            const useHus = !!husEl && !serverOn && (flagged || !trusted);
            const dueMs = !useHus ? STEP2_GENERIC_MS
                : flagged ? STEP2_HUS_FLAGGED_MS
                : STEP2_HUS_UNTRUSTED_MS;
            const waited = Date.now() - step2Since, remaining = dueMs - waited;
            // #686: until the advice comes, the one thing a first drive waits for on the phone.
            if (phoneHintEl) phoneHintEl.style.display = remaining > 0 && waited >= STEP2_PHONE_MS ? 'block' : 'none';
            if (remaining > 0) {
                step2TimeoutId = setTimeout(tick, Math.min(remaining, 1000));
                return;
            }
            if (useHus) {
                husEl.style.display = 'block';
                if (!flagged && troubleshootEl) {
                    // The five steps take a driver well over half a minute to perform;
                    // pulling the guide sooner would cut them off mid-way.
                    step2FallbackTimeoutId = setTimeout(() => {
                        step2FallbackTimeoutId = null;
                        husEl.style.display = 'none';
                        troubleshootEl.style.display = 'block';
                    }, Math.max(0, STEP2_FALLBACK_MS - (Date.now() - step2Since)));
                }
            } else if (troubleshootEl) {
                troubleshootEl.style.display = 'block';
            }
        };
        tick();
    }

}

/**
 * #667: the phone's word on the head unit server changed, or was lost with the link (null).
 * Back to the timers when it says nothing more. "on" leaves the picture its time (#686).
 */
function onServerState(word) {
    if (!serverButton) return;
    serverOn = word === 'on';
    // Only a new word starts the wait again, not the same one repeated on each connection.
    if (word && word !== serverWord) {
        serverWord = word;
        step2Since = 0;
    }
    serverButton.onPhone(word);
}

/**
 * Converts screen coordinates to canvas coordinates, accounting for canvas position, scaling,
 * and image margins within the canvas
 * @param {number} screenX - The X coordinate on the screen
 * @param {number} screenY - The Y coordinate on the screen
 * @returns {{x: number, y: number}} The converted coordinates relative to the canvas
 */
function convertToCanvasCoordinates(screenX, screenY) {
    // R5a (audit 2026-07-07): getBoundingClientRect ran PER TOUCH (up to 2N per
    // touchstart, N per native touchmove at 60-120 Hz) — a forced layout each
    // time any DOM mutation (warning banner, debug panel) left layout dirty.
    // The canvas only moves on resize/updateCanvasSize, so read once and cache.
    if (!cachedCanvasRect) {
        cachedCanvasRect = canvasElement.getBoundingClientRect();
    }
    const canvasRect = cachedCanvasRect;
    
    // Calculate the position relative to the canvas's top-left corner
    const canvasRelativeX = screenX - canvasRect.left;
    const canvasRelativeY = screenY - canvasRect.top;
    
    // Taille réelle de l'image (sans les marges internes du canvas)
    const imageWidth = width - (widthMargin || 0);
    const imageHeight = height - (heightMargin || 0);
    
    // Same zoom as updateCanvasSize, so a tap lands where the picture is drawn
    const actualZoomFactor = displayZoom(imageWidth, imageHeight);
    
    // Taille réelle de l'image affichée après zoom
    const displayedImageWidth = imageWidth * actualZoomFactor;
    const displayedImageHeight = imageHeight * actualZoomFactor;
    
    // Calculer les marges d'affichage (bandes noires) autour de l'image
    const displayMarginX = (canvasRect.width - displayedImageWidth) / 2;
    const displayMarginY = (canvasRect.height - displayedImageHeight) / 2;
    
    // Position relative à l'image affichée (en excluant les marges d'affichage)
    const imageRelativeX = canvasRelativeX - displayMarginX;
    const imageRelativeY = canvasRelativeY - displayMarginY;
    
    // Calculer les pourcentages par rapport à la taille de l'image affichée
    const percentX = imageRelativeX / displayedImageWidth;
    const percentY = imageRelativeY / displayedImageHeight;
    
    // Appliquer les pourcentages aux dimensions réelles du canvas et ajouter l'offset des marges internes
    // La marge interne est divisée par 2 car elle est répartie des deux côtés
    const x = Math.floor((widthMargin || 0) / 2 + (percentX * imageWidth));
    const y = Math.floor((heightMargin || 0) / 2 + (percentY * imageHeight));
    
    return { x, y };
}

function handlepossition(possition){
    demuxDecodeWorker.postMessage({
        action: "GPS",
        accuracy: possition.coords.accuracy,
        latitude: possition.coords.latitude,
        longitude: possition.coords.longitude,
        altitude: possition.coords.altitude,
        heading: possition.coords.heading,
        speed: possition.coords.speed
    });
}

function abortFetching() {
    console.log('Now aborting');
    if (controller) {
        controller.abort();
    }
}

/**
 * Essaie de se connecter à un port spécifique
 * @param {number} port - Le port à tester
 * @param {AbortController} controller - Le contrôleur d'abandon
 * @returns {Promise} Promise qui se résout avec les données ou se rejette
 */
/**
 * Tesla software 2026.26 (Chromium 148) raised the browser's devicePixelRatio
 * from 1.0 to about 1.5 without changing the panel, so innerWidth/innerHeight
 * now count about two thirds of the physical pixels. Reporting them as-is makes
 * Android Auto lay out a 773x601 picture that the browser then upscales 1.53x.
 * With ?hidpi=1 the page sends the physical size itself. Without it the page
 * sends CSS pixels plus its dpr, and an APK that knows #366 scales the window
 * and the interface density itself; older APKs ignore the dpr (issue #366).
 */
function discoveryViewport() {
    const dpr = findGetParameter("hidpi") === "1" ? (window.devicePixelRatio || 1) : 1;
    return {
        w: Math.round(window.innerWidth * dpr),
        h: Math.round(window.innerHeight * dpr),
        dpr: dpr
    };
}

/**
 * One debug-panel line with everything needed to judge sharpness from a photo:
 * effectiveScale > 1 means the browser upscales the Android Auto picture.
 */
function logGeometry() {
    const sent = discoveryViewport();
    const contentW = width - (widthMargin || 0);
    const contentH = height - (heightMargin || 0);
    const realDpr = window.devicePixelRatio || 1;
    const physicalW = window.innerWidth * realDpr;
    const effectiveScale = contentW > 0 ? Math.round(physicalW / contentW * 100) / 100 : 0;
    appendDebugLog({ ts: Date.now(), msg: 'geom: css=' + window.innerWidth + 'x' + window.innerHeight
        + ' dpr=' + Math.round(realDpr * 100) / 100
        + ' hidpi=' + (findGetParameter("hidpi") || 'auto')
        + ' sent=' + sent.w + 'x' + sent.h
        + ' stream=' + width + 'x' + height
        + ' margins=' + (widthMargin || 0) + 'x' + (heightMargin || 0)
        + ' content=' + contentW + 'x' + contentH
        + ' scale=x' + effectiveScale });
}

async function tryPort(port, controller) {
    const viewport = discoveryViewport();
    // ?hidpi=1: w/h are physical. ?hidpi=0: the phone must not scale. Absent: the phone decides.
    const hidpiParam = findGetParameter("hidpi");
    const hidpiQuery = hidpiParam === "1" || hidpiParam === "0" ? `&hidpi=${hidpiParam}` : "";
    const realDpr = Math.round((window.devicePixelRatio || 1) * 100) / 100;
    const screenW = window.screen ? screen.width : 0;
    const screenH = window.screen ? screen.height : 0;
    const urlToFetch = `https://taada.top:${port}/getsocketport?w=${viewport.w}&h=${viewport.h}&webcodec=${supportedWebCodec}`
        + `&dpr=${realDpr}${hidpiQuery}&sw=${screenW}&sh=${screenH}`;
    
    console.log(`Trying port ${port}...`);
    
    return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
            reject(new Error(`Timeout on port ${port}`));
        }, 3000); // Timeout plus court par port
        
        fetch(urlToFetch, {method: 'get', signal: controller.signal})
            .then(response => {
                clearTimeout(timeout);
                if (!response.ok) {
                    throw new Error(`HTTP ${response.status} on port ${port}`);
                }
                return response.text();
            })
            .then(data => {
                if (isJson(data)) {
                    console.log(`Successfully connected to port ${port}`);
                    resolve({data, port});
                } else {
                    reject(new Error(`Invalid response from port ${port}`));
                }
            })
            .catch(error => {
                clearTimeout(timeout);
                reject(error);
            });
    });
}

/**
 * Teste plusieurs ports successivement jusqu'à trouver un serveur
 */
async function checkPhone() {
    console.log('Starting server discovery...');

    // Step 1/3: Server Discovery
    updateConnectionProgress(1, tr('status.discovering'));

    controller = new AbortController();

    try {
        // Essayer chaque port successivement
        for (let i = 0; i < MAX_PORT_RETRIES; i++) {
            const port = DEFAULT_HTTPS_PORT + i;
            
            try {
                const result = await tryPort(port, controller);
                
                // Vérifier si la page est cachée avant de traiter
                if (document.hidden) {
                    setTimeout(() => {
                        checkPhone();
                    }, 2000);
                    return;
                }
                
                // Serveur trouvé, traiter la réponse
                const json = JSON.parse(result.data);

                // Ajouter le port utilisé aux logs pour information
                console.log(`Server found on port ${result.port}, processing response...`);

                // Update progress: Server found, moving to next step
                updateConnectionProgress(1, tr('status.serverFound'));

                postWorkerMessages(json);
                return; // Succès, arrêter la recherche
                
            } catch (error) {
                console.log(`Port ${port} failed: ${error.message}`);

                // Not the port: the phone answered, and the page failed after giving its canvas to the
                // worker. A canvas is given once, so each further try failed the same way, for ever (#353).
                if (offscreen) {
                    appendDebugLog({ ts: Date.now(), msg: '[start-failed] ' + error.message });
                    onEngineFailure(error.message);
                    return;
                }
                
                // Continuer avec le port suivant
                if (i === MAX_PORT_RETRIES - 1) {
                    // C'était la dernière tentative
                    throw new Error(`No server found after testing ports ${DEFAULT_HTTPS_PORT} to ${DEFAULT_HTTPS_PORT + MAX_PORT_RETRIES - 1}`);
                }
            }
        }
    } catch (error) {
        console.error('Server discovery failed:', error);
        
        // Afficher un message d'erreur à l'utilisateur
        /*if (warningElement) {
            warningElement.style.display = "block";
            logElement.style.display = "none";
            warningElement.innerText = tr('warn.cannotConnect');
        }*/
        
        // Réessayer après un délai
        setTimeout(() => {
            /*if (warningElement) {
                warningElement.style.display = "none";
                logElement.style.display = "block";
            }*/
            checkPhone();
        }, 5000);
    }
}

function findGetParameter(parameterName) {
    var result = null,
        tmp = [];
    location.search
        .substring(1)
        .split("&")
        .forEach(function (item) {
            tmp = item.split("=");
            if (tmp[0] === parameterName) result = decodeURIComponent(tmp[1]);
        });
    return result;
}

/**
 * True when the phone drew the content at the window's physical size: an APK that scales by
 * the dpr this page sends, or ?hidpi=1. Only happens when the stream is at least that big
 * (1080p on a Tesla 2026.26 window). At 720p the phone draws 924x720 for a 1183x920 window:
 * that picture must still be scaled. Older APKs draw the CSS size, so this stays false.
 */
function isPixelExact(imageWidth, imageHeight) {
    if (findGetParameter("hidpi") === "0" || !(window.devicePixelRatio > 1)) return false;
    const dpr = window.devicePixelRatio;
    return Math.abs(imageWidth - window.innerWidth * dpr) <= 2
        && Math.abs(imageHeight - window.innerHeight * dpr) <= 2;
}

/**
 * CSS pixels per stream pixel. Default: "contain" the Android Auto content in the window.
 * Pixel-exact: one stream pixel per device pixel; any other factor, even 0.9997, makes the
 * browser resample the whole picture (measured on a live phone: half the text sharpness).
 */
function displayZoom(imageWidth, imageHeight) {
    if (isPixelExact(imageWidth, imageHeight)) {
        return 1 / window.devicePixelRatio;
    }
    return Math.min(window.innerWidth / imageWidth, window.innerHeight / imageHeight);
}

function updateCanvasSize() {
    cachedCanvasRect = null; // canvas geometry is about to change (R5a cache)
    const imageWidth = width - (widthMargin || 0);
    const imageHeight = height - (heightMargin || 0);
    const zoom = displayZoom(imageWidth, imageHeight);
    canvasElement.style.width = `${width * zoom}px`;
    canvasElement.style.height = `${height * zoom}px`;
    // At a fractional devicePixelRatio (Tesla: 1.53) Chromium still filters a canvas laid
    // out 1:1, which halved text sharpness on a live phone. Nearest-neighbour is the identity
    // at 1:1, so it only removes that filter; never set it when the picture is scaled.
    canvasElement.style.imageRendering = isPixelExact(imageWidth, imageHeight) ? 'pixelated' : '';
}

function postWorkerMessages(json) {  
    if (json.hasOwnProperty("resolutionChanged")) {
        console.log("Resolution adjusted dynamically to " + json.width + "x" + json.height);
        
        // Ajuster le canvas sans recharger la page
        width = json.width;
        height = json.height;

        widthMargin = json.widthMargin;
        heightMargin = json.heightMargin;
        
        // Seul le worker peut mettre à jour le canvas après transferControlToOffscreen
        // Envoyer les deux messages séparément pour plus de clarté
        
        // 1. Informer le worker de la nouvelle résolution du décodeur
        demuxDecodeWorker.postMessage({
            action: "RESIZE", 
            width: width, 
            height: height
        });
        
        // 2. Demander une nouvelle keyframe pour obtenir la bonne résolution
        demuxDecodeWorker.postMessage({
            action: "CLEAR_BUFFERS"
        });
                
        // Afficher un message temporaire
        warningElement.style.display = "block";
        logElement.style.display = "none";
        warningElement.innerText = "Résolution ajustée à " + width + "x" + height;
        setTimeout(function() {
            warningElement.style.display = "none";
            logElement.style.display = "block";
        }, 3000);
    }
    if (json.hasOwnProperty("debug")) {
        debug = json.debug;
    }
    if (json.hasOwnProperty("usebt")) {
        usebt = json.usebt;
    }
    // Android Auto >= 17.4 removed the wireless-startup path, so the session can only
    // come up through AA's developer head unit server, which the user has to switch on
    // by hand. The driver is looking at THIS screen, not at the phone, so remember the
    // flag here and show the two taps instead of the generic "step 2 is slow" advice.
    if (json.hasOwnProperty("aaHeadunitServerRequired")) {
        aaHeadunitServerRequired = json.aaHeadunitServerRequired === true;
    }
    clientEventsEnabled = json.clientEvents === true;
    port = json.port;
    // B1 control-channel discovery: a build-66+ phone advertises a SECOND
    // WebSocket port dedicated to PING/PONG + touch, so those small control
    // messages no longer queue behind bulk H.264 video (head-of-line blocking).
    // Absent/null on older phones → controlChannelPort stays falsy and the worker
    // keeps everything on the single video socket (byte-identical legacy path).
    const advertisedControlChannelPort = json.controlChannelPort || null;
    if (json.resolution === 2) {
        width = 1920;
        height = 1080;
        
        // Valeurs par défaut pour les marges si non spécifiées
        widthMargin = json.widthMargin || 0;
        heightMargin = json.heightMargin || 0;
        
        updateCanvasSize();
    } else if (json.resolution === 1) {
        width = 1280;
        height = 720;
        
        // Valeurs par défaut pour les marges si non spécifiées
        widthMargin = json.widthMargin || 0;
        heightMargin = json.heightMargin || 0;
        
        updateCanvasSize();
    } else {
        width = 800;
        height = 480;
        
        // Valeurs par défaut pour les marges si non spécifiées
        widthMargin = json.widthMargin || 0;
        heightMargin = json.heightMargin || 0;
        
        updateCanvasSize();
    }
    logGeometry();

    if (json.hasOwnProperty("buildversion")) {
        appVersion = parseInt(json.buildversion);
    }

    // Build 73+ is the floor the DEPLOYED Pages bundle already enforces — this line
    // was edited directly in the io repo and is repatriated here (F14, audit
    // 2026-07-07) so a redeploy from this repo no longer regresses the gate to 65.
    if (appVersion < 73) {
        alert(tr('alert.tooOld', { build: appVersion }));
        //return;
    } else {
        latestVersion.then((latest) => showUpdateNotice(appVersion, latest));
    }

    const forceBroadway = findGetParameter("broadway") === "1";
    // ?webcodec=1: force WebCodecs and disable the Broadway demotion (diagnostic).
    const forceWebCodec = findGetParameter("webcodec") === "1";

    // HOTFIX 2026-07-12: builds 66-70 ship the B1 server WITHOUT the dead-man
    // re-arm (Fix A, vc71+), so once the 03/07 root deploy activated B1 their
    // video-focus stopped tracking browser liveness and AA closes the session
    // ("AA needs you" window). Gate B1 on the advertised buildversion so those
    // APKs fall back to the proven single-socket path; vc71+ keep B1 (the
    // dominant window mode measured on 12/07 happens with NO browser attached,
    // so disabling B1 fleet-wide would not help and would re-create PONG
    // head-of-line stalls). ?b1=1 forces B1 on, ?b1=0 forces it off (A/B
    // diagnostics). Keep the constant in sync with async_decoder.js.
    const B1_MIN_BUILDVERSION = 71;
    const b1Param = findGetParameter("b1");
    const b1Enabled = b1Param === "1" || (b1Param !== "0" && appVersion >= B1_MIN_BUILDVERSION);
    const controlChannelPort = b1Enabled ? advertisedControlChannelPort : null;


    canvasElement.width = width;
    canvasElement.height = height;
    
    // Appliquer la transformation d'échelle au conteneur
    //canvasElement.style.transform = "scale(" + zoom + ")";

    // Transfert du contrôle au worker
    offscreen = canvasElement.transferControlToOffscreen();
    
    // Initialiser le worker avec le canvas offscreen
    demuxDecodeWorker.postMessage(
        {canvas: offscreen, port: port, controlChannelPort: controlChannelPort, b1Param: b1Param, action: 'INIT', clientEvents: clientEventsEnabled, appVersion: appVersion, broadway: forceBroadway, forceWebCodec: forceWebCodec, width: width, height: height, debug: debug || debugPanelEnabled},
        [offscreen]
    );
    // #557: the freeze the previous page was showing when it went away.
    if (reloadedFreeze) {
        sendClientEvent(reloadedFreeze);
        reloadedFreeze = null;
    }

    if (!usebt) //If useBT is disabled start 2 websockets for PCM audio and create audio context
    {
        usebt = json.usebt;
        //document.getElementById("muteicon").style.display="block";
    }

    // Show the waiting message after socket port is retrieved
    canvasElement.style.display = "block";
    document.getElementById("info").style.display = "none";

    // Vérifier que waitingMessageElement existe
    if (waitingMessageElement) {
        console.log("Showing waiting message");
        waitingMessageElement.style.display = "flex";
        // Step 2/3: Socket connection will be handled by worker
        updateConnectionProgress(2, tr('status.connectingStream'));
    } else {
        console.error("waitingMessageElement is null, trying to get it again");
        waitingMessageElement = document.getElementById('waiting-message');
        if (waitingMessageElement) {
            console.log("Got waitingMessageElement, showing it");
            waitingMessageElement.style.display = "flex";
            updateConnectionProgress(2, tr('status.connectingStream'));
        } else {
            console.error("waitingMessageElement still not found");
        }
    }

    demuxDecodeWorker.addEventListener("message", function (e) {

        // 🚨 NOUVEAU: Gérer le shutdown du serveur EN PREMIER (priorité maximale)
        if (e.data.hasOwnProperty('serverShutdown')) {
            console.warn('Server shutdown detected:', e.data.reason);

            // The phone announces a restart twice, 500 ms apart (restartService, then
            // onDestroy). The first one is being handled: one reload request, not two.
            if (isServerShuttingDown) return;

            // Marquer le flag pour éviter les actions en double
            isServerShuttingDown = true;
            // The shutdown screen replaces any badge or pending waiting screen.
            clearConnectionLostUi();

            // #681: the free session is over. Its screen stays until a picture comes back.
            if (e.data.reason === 'demo_ended') {
                onDemoEnded();
                return;
            }

            // Cacher le message waiting
            if (waitingMessageElement) {
                waitingMessageElement.style.display = "none";
            }

            // 🚨 Afficher l'overlay d'erreur permanent
            showErrorOverlay(tr('overlay.serverDisconnected'));

            setTimeout(() => {
                reloadWhenOnline('Server shutdown', true);
            }, 3000);

            return;
        }

        // 🚨 NOUVEAU: Ignorer tous les autres messages si le serveur est en shutdown
        if (isServerShuttingDown) {
            console.log('Server is shutting down, ignoring message:', e.data);
            return;
        }

        if (e.data.hasOwnProperty('error')) {
            console.error('Socket error received:', e.data.error);
            forcedRefreshCounter++;

            // Transient connection errors recover via the worker's in-place
            // WebSocket reconnect — never reload the page. The page is hosted
            // remotely (app.taada.top), so a reload hangs in a no-coverage zone.
            // serverShutdown stays the only legitimate reload path.
            warningElement.style.display = "block";
            logElement.style.display = "none";
            warningElement.innerText = "Error detected: " + e.data.error;
            setTimeout(function() {
                warningElement.style.display = "none";
                logElement.style.display = "block";
            }, 5000);
            return;
        }

        // #377: the worker's no-data watchdog went quiet for 3 s and is probing the
        // phone, socket still open. Badge only: the last picture stays visible.
        if (e.data.hasOwnProperty('stall')) {
            const stall = e.data.stall;
            if (stall.active) {
                // The picture did not hold: the previous silence is not over.
                if (recoveryConfirmTimer) {
                    clearTimeout(recoveryConfirmTimer);
                    recoveryConfirmTimer = null;
                }
                if (!isWaitingForReload) {
                    // What the waiting screen will say if this stall outlasts 15 s: no reconnect
                    // has happened yet (a later connectionLost overwrites it).
                    lastLossFamily = 'ND';
                    lastLossAttempt = 0;
                    lastLossReason = 'no data (socket kept open)';
                    showStallBadge();
                    // Counted from the silence itself, so the 15 s promise holds even if the
                    // socket close behind it is slow to complete.
                    armEscalation(stall.since);
                    if (escalationDue) {
                        escalationDue = false;
                        escalateConnectionLost('timeout');
                    }
                }
            } else if (stall.outcome === 'recovered') {
                // A live frame is back on the same socket (the worker waits for one, a PONG
                // alone does not get here). The badge goes; the waiting-screen timer and the
                // waiting screen itself only go once the picture has held RECOVERY_CONFIRM_MS.
                hideStallBadge();
                if (!recoveryConfirmTimer) {
                    recoveryConfirmTimer = setTimeout(() => {
                        recoveryConfirmTimer = null;
                        closeConnectionLostUi();
                    }, RECOVERY_CONFIRM_MS);
                }
            }
            return;
        }

        if (e.data.hasOwnProperty('freeze')) {
            onPictureFreeze(e.data.freeze);
            return;
        }

        // #353: frames arrive and none reaches the screen. The worker is on it: the badge says so.
        if (e.data.hasOwnProperty('pictureStuck')) {
            if (e.data.pictureStuck) {
                showStallBadge();
            } else if (!escalateTimer) {   // else the link is silent too, and the badge is its own
                hideStallBadge();
            }
            return;
        }

        // #353: the worker cannot show anything with this canvas.
        if (e.data.hasOwnProperty('engineFailed')) {
            onEngineFailure(e.data.engineFailed);
            return;
        }

        // #426: the phone's support ID, sent on each video connection.
        if (e.data.hasOwnProperty('sessionInfo')) {
            supportId = e.data.sessionInfo.supportId || '';
            try { if (supportId) localStorage.setItem(LAST_SUPPORT_ID_KEY, supportId); } catch (err) { /* storage blocked */ }
            return;
        }

        // #667: before the first picture only, the button has nothing to do after it.
        if (e.data.hasOwnProperty('serverState')) {
            if (!videoFrameReceived) onServerState(e.data.serverState);
            return;
        }

        // #747: the guide then gives the word the driver reads on the phone.
        if (e.data.hasOwnProperty('menuNames')) {
            if (window.TaadaI18n) window.TaadaI18n.say('hus.startServerEntry', e.data.menuNames.startServer);
            return;
        }

        // 🚨 NOUVEAU: Gérer la perte de connexion
        if (e.data.hasOwnProperty('connectionLost')) {
            if (!videoFrameReceived) onServerState(null);
            console.error('Connection lost to server:', e.data.reason);
            lastLossReason = e.data.reason || '';
            lastLossAttempt = e.data.reconnectionAttempt || 1;
            lastLossFamily = e.data.family || 'CL';

            // 🚨 Ne pas afficher l'overlay si on est déjà en attente de reload
            // (notre fonction reloadWhenOnline gère déjà l'affichage)
            if (!isWaitingForReload) {
                // #377: the socket was closed and the worker reconnects in place.
                // Keep the last picture (or the 2/3 screen before any picture) with
                // the discreet badge; the full waiting screen comes only once the
                // outage is long (OVERLAY_ESCALATE_MS of silence) or a retry failed.
                // Hidden again by videoFrameReceived, never on a timer.
                showStallBadge();
                if (lastLossAttempt >= 2) {
                    escalateConnectionLost('retry_failed');
                } else {
                    armEscalation(e.data.silentSince || Date.now());
                }
            }

            return;
        }

        // 🚨 Reconnexion: le worker a re-découvert la résolution du téléphone
        // après une coupure et a pu redimensionner le décodeur et le canvas.
        // Ré-appliquer la géométrie gérée par le thread principal — le
        // dimensionnement CSS (letterbox) et la conversion des coordonnées
        // tactiles — pour qu'un changement de résolution survive à la coupure.
        if (e.data.hasOwnProperty('resolutionUpdate')) {
            const update = e.data.resolutionUpdate;
            console.log(`Reconnect resolution update: ${update.width}x${update.height}, margins ${update.widthMargin}x${update.heightMargin}`);
            width = update.width;
            height = update.height;
            widthMargin = update.widthMargin;
            heightMargin = update.heightMargin;
            updateCanvasSize();
            return;
        }

        if (e.data.hasOwnProperty('warning')) {
            warningElement.style.display="block";
            logElement.style.display="none";
            warningElement.innerText=e.data.warning;
            setTimeout(function (){
                warningElement.style.display="none";
                logElement.style.display="block";
            },2000);
        }

        // Handle AA status updates from worker
        // Handle connection progress updates from worker
        if (e.data.hasOwnProperty('connectionProgress')) {
            const progress = e.data.connectionProgress;
            updateConnectionProgress(progress.step,
                PROGRESS_KEYS[progress.message] ? tr(PROGRESS_KEYS[progress.message]) : progress.message);
            // #353: the phone answers again and no picture ever came: what helps the driver is the
            // 2/3 screen and its advice, not a badge or a waiting screen over them.
            if (progress.step === 2 && !videoFrameReceived) closeConnectionLostUi();
            // #354: reconnected locally after a phone shutdown, the socket is back and
            // only the picture is missing (Android Auto not projecting yet). Show the
            // 2/3 screen and its guidance, as the reload would have.
            if (progress.step === 2 && reloadWait && reloadWait.cancellable && waitingMessageElement) {
                waitingMessageElement.style.display = "flex";
                hideErrorOverlay();
            }
        }

        // F3: the worker declared the GL context unrecoverable (silent loss, no
        // restore for 15s). Only a page reload rebuilds the canvas pipeline.
        if (e.data.hasOwnProperty('fatalFreeze')) {
            appendDebugLog({ ts: Date.now(), msg: '[fatal-freeze] ' + e.data.fatalFreeze });
            reloadWhenOnline('fatal freeze: ' + e.data.fatalFreeze);
            return;
        }

        // Hide the waiting message when first video frame is received
        if (e.data.hasOwnProperty('videoFrameReceived')) {
            console.log("Video frame received message received!", e.data);
            hideDemoEnd();
            if (!videoFrameReceived && serverButton) serverButton.onPicture();
            if (!videoFrameReceived && window.FeedbackSnackbar) window.FeedbackSnackbar.onPicture();
            videoFrameReceived = true;

            // #354: the stream came back locally while the page was waiting for
            // internet to reload after a phone shutdown. Drop that reload.
            if (reloadWait && reloadWait.cancellable) {
                reloadWait.cancel();
                isWaitingForReload = false;
            }

            // Stream is live again — clear any reconnecting overlay, unless a reload
            // is still owed (worker crash, GL freeze): its overlay says so.
            clearConnectionLostUi();
            if (!reloadWait) hideErrorOverlay();

            // Healthy stream: forget past worker crashes (F2 reload budget resets).
            try { sessionStorage.removeItem(WORKER_CRASH_KEY); } catch (err) { /* ignore */ }

            // Update to step 3/3 - Stream ready
            updateConnectionProgress(3, tr('status.streamReady'));

            // Hide the waiting message after a short delay to show completion
            setTimeout(() => {
                if (waitingMessageElement) {
                    waitingMessageElement.style.display = "none";
                    console.log("Hiding waiting message");
                } else {
                    console.error("waitingMessageElement not found");
                }
            }, 1000);
        }

        if (debug) {
            logElement.innerText = `${height}p - FPS ${e.data.fps}, decoder que: ${e.data.decodeQueueSize}, pendingFrame: ${e.data.pendingFrames}, forced refresh counter: ${forcedRefreshCounter}`;
        }

    });

    if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
        demuxDecodeWorker.postMessage({action: "NIGHT", value: true});
    } else {
        demuxDecodeWorker.postMessage({action: "NIGHT", value: false});
    }

    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', event => {
        demuxDecodeWorker.postMessage({action: "NIGHT", value: event.matches});
    });

    // Relay page visibility to the worker. A Worker cannot observe
    // document.visibilityState, yet it is the only reliable way to tell a REAL
    // backgrounding (phone call → timers frozen, re-prime on resume) from a
    // CPU-starved event loop (timers late but page visible → the liveness
    // watchdogs must keep running, see workerWasSuspended()).
    document.addEventListener('visibilitychange', () => {
        demuxDecodeWorker.postMessage({action: "VISIBILITY", hidden: document.visibilityState === 'hidden'});
    });

    //setInterval(function(){navigator.geolocation.getCurrentPosition(handlepossition);},500);
}

function getLocation() {
    navigator.geolocation.getCurrentPosition(getPosition);
}

function getPosition(pos) {
    clearTimeout(timeoutId);
    // F9a: `socket` is never assigned in main.js — the old direct send was a
    // guaranteed TypeError if the commented GPS poll ever came back. Route via
    // the worker like the live handlepossition path.
    demuxDecodeWorker.postMessage({
        action: "GPS",
        latitude: pos.coords.latitude,
        longitude: pos.coords.longitude,
        altitude: pos.coords.altitude,
        accuracy: pos.coords.accuracy,
        heading: pos.coords.heading,
        speed: pos.coords.speed
    });
    timeoutId = setTimeout(getLocation, 250);
}

function isJson(item) {
    item = typeof item !== "string"
        ? JSON.stringify(item)
        : item;
    try {
        item = JSON.parse(item);
    } catch (e) {
        return false;
    }
    return typeof item === "object" && item !== null;
}

// Ajout de variables pour la gestion optimisée des événements tactiles multitouch
let activeTouches = new Map(); // Suivi des touches actives avec leurs IDs
let touchMovePending = false;
let latestTouchData = null;  // Stocke les données converties, pas l'événement
// 4ms (250Hz) → plus fluide mais plus gourmand en ressources
// 8ms (120Hz) → bon équilibre entre fluidité et performance
// 16ms (60Hz) → économie supplémentaire de ressources mais un peu moins fluide

/**
 * Convertit une TouchList en tableau de coordonnées avec leurs IDs
 * @param {TouchList} touchList - Liste des touches
 * @returns {Array} Tableau d'objets {id, x, y}
 */
function convertTouchListToCoords(touchList) {
    const coords = [];
    for (let i = 0; i < touchList.length; i++) {
        const touch = touchList[i];
        const canvasCoords = convertToCanvasCoordinates(touch.clientX, touch.clientY);
        coords.push({
            id: touch.identifier,
            x: canvasCoords.x,
            y: canvasCoords.y
        });
    }
    return coords;
}

/**
 * Initialise l'audio au premier contact tactile si nécessaire
 */
function initializeAudioOnFirstTouch() {
    // TEMPORAIREMENT DESACTIVE : Empêche l'avertissement "Vidéo bridée" sur le navigateur Tesla (2026.2.6.1) dû à la détection de l'AudioContext
    return;

    if (!audiostart && !usebt) {
        mediaPCM = new PCMPlayer({
            encoding: '16bitInt',
            channels: 2,
            sampleRate: 48000
        });
        ttsPCM = new PCMPlayer({
            encoding: '16bitInt',
            channels: 1,
            sampleRate: 16000
        });
        const muteIcon = document.getElementById("muteicon");
        if (muteIcon) {
            muteIcon.remove();
        }
        startAudio();
        audiostart = true;
    }
}

/**
 * Gère l'événement touchstart
 * @param {TouchEvent} event - L'événement tactile
 */
function handleTouchStart(event) {
    if (!videoFrameReceived) {
        // F5/F11 (audit 2026-07-07): while no stream is on screen, an unconditional
        // preventDefault killed the compatibility click events, so every link and
        // button on this page was dead to touch: the Play Store badge, the email
        // reveal, the reset button, and now the video-guide QR. Touches converted
        // before INIT also used undefined width/height (NaN -> 0) and got REPLAYED to
        // Android Auto as ghost taps at (0,0) once the stream came up. Nothing on
        // screen to touch = nothing to send, keep native semantics.
        return;
    }
    event.preventDefault();
    initializeAudioOnFirstTouch();

    const newTouches = convertTouchListToCoords(event.changedTouches);
    newTouches.forEach(touch => activeTouches.set(touch.id, touch));

    const allTouches = convertTouchListToCoords(event.touches);

    // DEBUG: Logs détaillés pour comprendre le problème
    //console.log('[MULTITOUCH_DOWN] event.changedTouches.length:', event.changedTouches.length);
    //console.log('[MULTITOUCH_DOWN] event.touches.length:', event.touches.length);
    //console.log('[MULTITOUCH_DOWN] newTouches:', JSON.stringify(newTouches));
    //console.log('[MULTITOUCH_DOWN] allTouches:', JSON.stringify(allTouches));
    //console.log('[MULTITOUCH_DOWN] activeTouches.size:', activeTouches.size);

    // Envoyer l'événement multitouch principal
    demuxDecodeWorker.postMessage({
        action: "MULTITOUCH_DOWN",
        touches: newTouches,
        allTouches: allTouches,
        timestamp: performance.now()
    });

    // Note: Les événements legacy (DOWN) ont été supprimés car MULTITOUCH_DOWN
    // gère maintenant à la fois le single touch et le multitouch
}

bodyElement.addEventListener('touchstart', handleTouchStart, { passive: false });

/**
 * Gère les événements touchend et touchcancel
 * @param {TouchEvent} event - L'événement tactile
 */
function handleTouchEnd(event) {
    if (!videoFrameReceived) {
        return; // F5/F11: same gate as handleTouchStart
    }
    event.preventDefault();

    // CRITIQUE: Annuler tout MULTITOUCH_MOVE en attente pour éviter le bug "sticky touch"
    // Si un touchmove a programmé un requestAnimationFrame qui n'a pas encore été exécuté,
    // on doit l'empêcher de traiter les anciennes données de touch
    latestTouchData = null;

    const endedTouches = convertTouchListToCoords(event.changedTouches);
    endedTouches.forEach(touch => activeTouches.delete(touch.id));

    const allTouches = convertTouchListToCoords(event.touches);
    const action = event.type === 'touchend' ? 'MULTITOUCH_UP' : 'MULTITOUCH_CANCEL';

    // DEBUG: Logs pour MULTITOUCH_UP/CANCEL
    //console.log('[' + action + '] event.changedTouches.length:', event.changedTouches.length);
    //console.log('[' + action + '] event.touches.length:', event.touches.length);
    //console.log('[' + action + '] endedTouches:', JSON.stringify(endedTouches));
    //console.log('[' + action + '] allTouches:', JSON.stringify(allTouches));
    //console.log('[' + action + '] activeTouches.size:', activeTouches.size);

    // Envoyer l'événement multitouch principal
    demuxDecodeWorker.postMessage({
        action: action,
        touches: endedTouches,
        allTouches: allTouches,
        timestamp: performance.now()
    });

    // Note: Les événements legacy (UP) ont été supprimés car MULTITOUCH_UP
    // gère maintenant à la fois le single touch et le multitouch
}

bodyElement.addEventListener('touchend', handleTouchEnd, { passive: false });
bodyElement.addEventListener('touchcancel', handleTouchEnd, { passive: false });

/**
 * Boucle de mise à jour optimisée avec requestAnimationFrame
 * N'envoie que le dernier événement tactile avant le prochain rendu du navigateur
 */
function processTouchMove() {
    if (!latestTouchData) {
        touchMovePending = false;
        return;
    }

    const movingTouches = latestTouchData.touches;
    const timestamp = latestTouchData.timestamp;

    // Mettre à jour le suivi des touches actives
    movingTouches.forEach(touch => {
        activeTouches.set(touch.id, touch);
    });

    // DEBUG: Logs pour MULTITOUCH_MOVE
    //console.log('[MULTITOUCH_MOVE] movingTouches.length:', movingTouches.length);
    //console.log('[MULTITOUCH_MOVE] movingTouches:', JSON.stringify(movingTouches));
    //console.log('[MULTITOUCH_MOVE] activeTouches.size:', activeTouches.size);

    // Envoyer l'événement multitouch optimisé
    demuxDecodeWorker.postMessage({
        action: "MULTITOUCH_MOVE",
        touches: movingTouches,
        allTouches: movingTouches,  // CRUCIAL pour le multitouch en binaire !
        timestamp: timestamp
    });

    // Note: Les événements legacy (DRAG) ont été supprimés car MULTITOUCH_MOVE
    // gère maintenant à la fois le single touch et le multitouch

    latestTouchData = null;
    touchMovePending = false;
}

bodyElement.addEventListener('touchmove', (event) => {
    if (!videoFrameReceived) {
        return; // F5/F11: same gate as handleTouchStart
    }
    // Convertir les données tactiles IMMÉDIATEMENT pour éviter la mutation de l'événement
    // (le navigateur peut réutiliser l'objet TouchEvent pour des raisons de performance)
    latestTouchData = {
        touches: convertTouchListToCoords(event.touches),
        timestamp: performance.now()
    };

    // Si une mise à jour n'est pas déjà en attente, en programmer une
    if (!touchMovePending) {
        touchMovePending = true;
        requestAnimationFrame(processTouchMove);
    }
});

// Ajouter un écouteur d'événement pour le redimensionnement de la fenêtre
window.addEventListener('resize', () => {
    cachedCanvasRect = null; // R5a cache: viewport changed even if canvas size math doesn't run
    if (width && height) {
        updateCanvasSize();
    }
});

/**
 * Fonction de test pour simuler des événements multitouch
 * Utilisable depuis la console du navigateur
 */
window.simulateMultitouch = function(testType = 'basic') {
    console.log(`🟢 Simulating multitouch event: ${testType}`);
    
    if (testType === 'basic') {
        // Test basique avec 2 touches
        const touches = [
            { id: 0, x: 100, y: 100 },
            { id: 1, x: 200, y: 200 }
        ];
        
        console.log('📝 Sending MULTITOUCH_DOWN with 2 touches');
        demuxDecodeWorker.postMessage({
            action: "MULTITOUCH_DOWN",
            touches: touches,
            allTouches: touches,
            timestamp: performance.now()
        });
        
        // Simuler un mouvement après 500ms
        setTimeout(() => {
            const movedTouches = [
                { id: 0, x: 150, y: 150 },
                { id: 1, x: 250, y: 250 }
            ];
            console.log('📝 Sending MULTITOUCH_MOVE');
            demuxDecodeWorker.postMessage({
                action: "MULTITOUCH_MOVE",
                touches: movedTouches,
                allTouches: movedTouches,
                timestamp: performance.now()
            });
        }, 500);
        
        // Simuler la fin après 1000ms
        setTimeout(() => {
            console.log('📝 Sending MULTITOUCH_UP');
            demuxDecodeWorker.postMessage({
                action: "MULTITOUCH_UP",
                touches: touches,
                allTouches: [],
                timestamp: performance.now()
            });
        }, 1000);
        
    } else if (testType === 'pinch') {
        // Test de pincement (zoom)
        console.log('📝 Simulating pinch gesture');
        const startTouches = [
            { id: 0, x: 200, y: 200 },
            { id: 1, x: 300, y: 300 }
        ];
        
        demuxDecodeWorker.postMessage({
            action: "MULTITOUCH_DOWN",
            touches: startTouches,
            allTouches: startTouches,
            timestamp: performance.now()
        });
        
        // Simuler le rapprochement des doigts
        let step = 0;
        const pinchInterval = setInterval(() => {
            step++;
            const distance = 100 + (50 - step * 5); // Réduire la distance
            const centerX = 250;
            const centerY = 250;
            
            const pinchTouches = [
                { id: 0, x: centerX - distance/2, y: centerY - distance/2 },
                { id: 1, x: centerX + distance/2, y: centerY + distance/2 }
            ];
            
            console.log(`📝 Pinch step ${step}, distance: ${distance}`);
            demuxDecodeWorker.postMessage({
                action: "MULTITOUCH_MOVE",
                touches: pinchTouches,
                allTouches: pinchTouches,
                timestamp: performance.now()
            });
            
            if (step >= 10) {
                clearInterval(pinchInterval);
                demuxDecodeWorker.postMessage({
                    action: "MULTITOUCH_UP",
                    touches: pinchTouches,
                    allTouches: [],
                    timestamp: performance.now()
                });
                console.log('📝 Pinch gesture completed');
            }
        }, 100);
    }
    
    return true;
};

// Function to display email address only on user click to prevent bot detection
function setupContactLink() {
    const link = document.getElementById('contact-link');
    if (link) {
        link.addEventListener('click', function(e) {
            e.preventDefault();
            const email = 'seb.duboc.dev' + '@' + 'gmail.com';
            this.href = 'mailto:' + email;
            this.textContent = email;
            this.style.textDecoration = 'underline'; // Add underline to the email
            // Remove the click listener to allow normal link behavior
            this.removeEventListener('click', arguments.callee);
        });
    }
}

// Call the function when the page loads
document.addEventListener('DOMContentLoaded', setupContactLink);

// Wire up the Reset AA Profile button in the troubleshoot message
document.addEventListener('DOMContentLoaded', () => {
    const btnResetAA = document.getElementById('btn-reset-aa-profile');
    const confirmEl = document.getElementById('reset-aa-confirm');
    if (btnResetAA) {
        btnResetAA.addEventListener('click', () => {
            btnResetAA.disabled = true;
            if (confirmEl) confirmEl.style.display = 'block';
            demuxDecodeWorker.postMessage({ action: 'RESET_AA_PROFILE' });
        });
    }
});
checkPhone();

let audiostart=false;
let mediaPCM;
let ttsPCM;
let mediaPCMSocket;
let ttsPCMSocket;


function startAudio(){
    // Note: port est maintenant le port HTTPS découvert dynamiquement
    // Les ports audio restent relatifs à ce port de base
    mediaPCMSocket = new WebSocket(`wss://taada.top:${port+1}`);
    mediaPCMSocket.binaryType = "arraybuffer";
    mediaPCMSocket.addEventListener('open', () => {
        mediaPCMSocket.binaryType = "arraybuffer";
        console.log(`Media audio connected to port ${port+1}`);
    });
    mediaPCMSocket.addEventListener('message', event =>
    {
        var data = new Uint8Array(event.data);
        mediaPCM.feed(data);
    });

    ttsPCMSocket = new WebSocket(`wss://taada.top:${port+2}`);
    ttsPCMSocket.binaryType = "arraybuffer";
    ttsPCMSocket.addEventListener('open', () => {
        ttsPCMSocket.binaryType = "arraybuffer";
        console.log(`TTS audio connected to port ${port+2}`);
    });
    ttsPCMSocket.addEventListener('message', event =>
    {
        var data = new Uint8Array(event.data);
        ttsPCMSocket.send(JSON.stringify({action:"ACK"}));
        ttsPCM.feed(data);
    });
}

// ===================== Debug log panel (?debug) =====================
// Connection / reconnection diagnostics are relayed from the worker (which has
// no localStorage) and persisted HERE so they survive a page refresh. Logs are
// ALWAYS recorded — even without ?debug — because the events are rare (open,
// close, reconnect, shutdown) and cost a few KB at most. ?debug only controls
// whether the on-screen panel is shown, so a tester who hit the bug can simply
// reload with ?debug to read what happened. The panel is capped and collapsible
// so it never covers Android Auto, and it swallows its own touches so a tap on
// it is never injected into the stream.
const DEBUG_LOG_KEY = 'taada_debug_logs';
const DEBUG_LOG_MAX = 400;                       // hard cap on stored entries (~50 KB)
const DEBUG_LOG_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;   // drop entries older than 14 days
const debugPanelEnabled = /[?&]debug(=|&|$)/.test(location.search);
let debugLogs = loadDebugLogs();
let debugPanelBody = null;
let debugMetricsLine = null;
// Open by default under ?debug: the whole point is for the tester to SEE the
// logs and photograph the Tesla screen (no devtools in the car). The "—" button
// minimises it to a small pill to free Android Auto when needed.
let debugPanelCollapsed = false;

function loadDebugLogs() {
    try {
        const raw = localStorage.getItem(DEBUG_LOG_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        if (!Array.isArray(parsed)) return [];
        return TaadaDebugLogUtils.pruneDebugLogs(parsed, Date.now(), DEBUG_LOG_MAX_AGE_MS, DEBUG_LOG_MAX);
    } catch (e) {
        return [];
    }
}

function persistDebugLogs() {
    try {
        debugLogs = TaadaDebugLogUtils.pruneDebugLogs(debugLogs, Date.now(), DEBUG_LOG_MAX_AGE_MS, DEBUG_LOG_MAX);
        localStorage.setItem(DEBUG_LOG_KEY, JSON.stringify(debugLogs));
    } catch (e) {
        // Quota / private-mode failure: shed the oldest half and retry once, then
        // give up — diagnostics must never break playback.
        try {
            debugLogs = debugLogs.slice(Math.floor(debugLogs.length / 2));
            localStorage.setItem(DEBUG_LOG_KEY, JSON.stringify(debugLogs));
        } catch (e2) { /* give up silently */ }
    }
}

function pad2(n) { return n < 10 ? '0' + n : '' + n; }
function pad3(n) { return (n < 10 ? '00' : (n < 100 ? '0' : '')) + n; }
function formatTs(ts) {
    const d = new Date(ts);
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds()) + '.' + pad3(d.getMilliseconds());
}

function appendDebugLog(entry) {
    if (!entry || !entry.msg) return;
    const e = { ts: entry.ts || Date.now(), msg: String(entry.msg).slice(0, 1000) };
    debugLogs.push(e);
    persistDebugLogs();
    if (debugPanelEnabled && debugPanelBody) {
        renderDebugLine(e);
    }
    updateDebugPillCount();
}

// Mirror console.error/warn and uncaught errors into the persisted buffer so a
// single screenshot tells the whole story (not just the ~9 connection events).
(function installDebugCapture() {
    // Only wrap console + error listeners under ?debug. Capturing every
    // console.error/warn for ALL users means a synchronous localStorage write on
    // each call (e.g. the 5s connection-retry errors) — needless work on the car's
    // weak CPU. Rare connection events are still always recorded via the worker.
    if (!debugPanelEnabled) return;
    const wrap = (orig, level) => function () {
        try {
            const msg = Array.prototype.map.call(arguments, a =>
                (a && a.stack) ? a.stack : (typeof a === 'object' ? JSON.stringify(a) : String(a))
            ).join(' ');
            appendDebugLog({ ts: Date.now(), msg: '[' + level + '] ' + msg });
        } catch (e) { /* never let logging break the app */ }
        return orig.apply(this, arguments);
    };
    console.error = wrap(console.error.bind(console), 'error');
    console.warn  = wrap(console.warn.bind(console), 'warn');
    window.addEventListener('error', (ev) => {
        appendDebugLog({ ts: Date.now(), msg: '[onerror] ' + (ev.message || '') + ' @ ' + (ev.filename || '') + ':' + (ev.lineno || '') });
    });
    window.addEventListener('unhandledrejection', (ev) => {
        const r = ev && ev.reason;
        appendDebugLog({ ts: Date.now(), msg: '[unhandledrejection] ' + ((r && r.stack) || String(r)) });
    });
})();

function renderDebugLine(e) {
    const line = document.createElement('div');
    line.textContent = formatTs(e.ts) + '  ' + e.msg;
    line.style.cssText = 'padding:1px 0;border-bottom:1px solid rgba(255,255,255,0.06);white-space:pre-wrap;word-break:break-word;';
    debugPanelBody.appendChild(line);
    // Cap DOM nodes like the buffer — a long reconnect-error loop would otherwise
    // grow the panel unbounded and chew memory on the car's browser.
    while (debugPanelBody.childElementCount > DEBUG_LOG_MAX) {
        debugPanelBody.removeChild(debugPanelBody.firstChild);
    }
    debugPanelBody.scrollTop = debugPanelBody.scrollHeight;   // follow the latest
}

function makeDebugBtn(label, onClick) {
    const b = document.createElement('button');
    b.textContent = label;
    b.style.cssText = 'flex:0 0 auto;background:rgba(255,255,255,0.14);color:#fff;border:0;border-radius:4px;padding:3px 8px;margin-left:4px;font:11px monospace;cursor:pointer;';
    b.addEventListener('click', (ev) => { ev.stopPropagation(); onClick(); });
    return b;
}

function ensureDebugPanel() {
    if (!debugPanelEnabled || document.getElementById('taada-debug-panel')) return;

    const panel = document.createElement('div');
    panel.id = 'taada-debug-panel';
    panel.style.cssText = [
        'position:fixed', 'left:8px', 'bottom:8px', 'z-index:2147483646',
        'width:440px', 'max-width:46vw', 'max-height:42vh', 'display:flex', 'flex-direction:column',
        'background:rgba(0,0,0,0.82)', 'color:#9fe3a0', 'font:11px/1.35 monospace',
        'border:1px solid rgba(159,227,160,0.4)', 'border-radius:6px', 'overflow:hidden'
    ].join(';');

    const header = document.createElement('div');
    header.style.cssText = 'display:flex;align-items:center;padding:4px 6px;background:rgba(255,255,255,0.08);flex:0 0 auto;';
    const title = document.createElement('span');
    title.textContent = 'TaaDa logs' + (ASSET_VERSION ? ' ' + ASSET_VERSION.replace('?v=', 'v') : '');
    title.style.cssText = 'flex:1 1 auto;font-weight:bold;color:#fff;';
    header.appendChild(title);
    header.appendChild(makeDebugBtn('Copy', copyDebugLogs));
    header.appendChild(makeDebugBtn('Clear', clearDebugLogs));
    header.appendChild(makeDebugBtn('—', toggleDebugPanel));

    debugPanelBody = document.createElement('div');
    debugPanelBody.style.cssText = 'flex:1 1 auto;overflow-y:auto;overflow-x:hidden;padding:4px 6px;-webkit-overflow-scrolling:touch;';

    // Sticky live pipeline metrics line (1 Hz from the worker), always visible
    // above the scrolling log so a photo of the panel captures the current state.
    debugMetricsLine = document.createElement('div');
    debugMetricsLine.style.cssText = 'flex:0 0 auto;padding:3px 6px;background:rgba(255,255,255,0.05);color:#ffd479;white-space:pre-wrap;word-break:break-word;border-bottom:1px solid rgba(255,255,255,0.12);';
    debugMetricsLine.textContent = 'm: waiting for stream…';

    panel.appendChild(header);
    panel.appendChild(debugMetricsLine);
    panel.appendChild(debugPanelBody);

    const pill = document.createElement('button');
    pill.id = 'taada-debug-pill';
    pill.style.cssText = [
        'position:fixed', 'left:8px', 'bottom:8px', 'z-index:2147483646',
        'background:rgba(0,0,0,0.78)', 'color:#9fe3a0', 'font:11px/1 monospace',
        'border:1px solid rgba(159,227,160,0.5)', 'border-radius:14px', 'padding:6px 10px'
    ].join(';');
    pill.addEventListener('click', toggleDebugPanel);

    // Touch isolation: a tap on the panel or pill must NOT bubble to the body's
    // stream touch handlers (which would inject it into Android Auto). passive
    // so the panel body can still scroll on touch.
    [panel, pill].forEach(el => {
        ['touchstart', 'touchmove', 'touchend', 'touchcancel'].forEach(t =>
            el.addEventListener(t, ev => ev.stopPropagation(), { passive: true }));
    });

    document.body.appendChild(panel);
    document.body.appendChild(pill);

    debugLogs.forEach(renderDebugLine);   // replay persisted history
    applyDebugCollapsedState();
}

function applyDebugCollapsedState() {
    const panel = document.getElementById('taada-debug-panel');
    const pill = document.getElementById('taada-debug-pill');
    if (!panel || !pill) return;
    panel.style.display = debugPanelCollapsed ? 'none' : 'flex';
    pill.style.display = debugPanelCollapsed ? 'block' : 'none';
    if (!debugPanelCollapsed && debugPanelBody) {
        debugPanelBody.scrollTop = debugPanelBody.scrollHeight;
    }
    updateDebugPillCount();
}

function toggleDebugPanel() {
    debugPanelCollapsed = !debugPanelCollapsed;
    applyDebugCollapsedState();
}

function updateDebugPillCount() {
    const pill = document.getElementById('taada-debug-pill');
    if (pill) pill.textContent = '🐞 ' + debugLogs.length;
}

function clearDebugLogs() {
    debugLogs = [];
    metricsRing = [];
    try { localStorage.removeItem(DEBUG_LOG_KEY); } catch (e) { /* ignore */ }
    try { localStorage.removeItem(METRICS_KEY); } catch (e) { /* ignore */ }
    if (debugPanelBody) debugPanelBody.innerHTML = '';
    if (debugMetricsLine) debugMetricsLine.textContent = 'm: cleared';
    updateDebugPillCount();
}

function copyDebugLogs() {
    let text = debugLogs.map(e => formatTs(e.ts) + '  ' + e.msg).join('\n');
    if (metricsRing.length > 0) {
        text += '\n--- pipeline metrics (1 Hz, last ' + metricsRing.length + 's) ---\n'
            + metricsRing.map(mm => formatTs(mm.ts) + '  ' + formatMetrics(mm)).join('\n');
    }
    try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).catch(() => fallbackCopyDebug(text));
        } else {
            fallbackCopyDebug(text);
        }
    } catch (e) {
        fallbackCopyDebug(text);
    }
}

function fallbackCopyDebug(text) {
    try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.cssText = 'position:fixed;left:-9999px;top:0;';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
    } catch (e) { /* ignore — user can still screenshot the panel */ }
}

// ===================== Pipeline metrics (1 Hz from the worker) ==============
// Stage-by-stage latency diagnosis: arrival vs decode vs render rate, queue
// depths, worker event-loop drift, PONG age and PONG deficit (≈ seconds of
// backlog upstream of the worker). Kept in a ring, persisted so a tester can
// reproduce the lag, reload with ?debug, and read/copy the history.
const METRICS_KEY = 'taada_metrics';
const METRICS_MAX = 900;            // ~15 min of 1 Hz samples (~70 KB)
let metricsRing = (() => {
    // Reload the persisted ring so Copy after a reproduce-then-reload still
    // exports the samples leading up to the incident.
    try {
        const parsed = JSON.parse(localStorage.getItem(METRICS_KEY) || '[]');
        return Array.isArray(parsed) ? parsed : [];
    } catch (e) { return []; }
})();
let lastMetricsPersistAt = 0;
let lastMetricsSummaryAt = 0;

function formatMetrics(mm) {
    return 'm: rx=' + mm.rxFps + ' dec=' + mm.decFps + ' ren=' + mm.renFps + 'fps'
        + ' ' + mm.rxKBps + 'KB/s'
        + ' ' + (mm.path || '?')
        + ' dq=' + mm.dq + ' pf=' + mm.pf
        + ' bk=' + mm.backlog + ' pd=' + mm.pongDef
        + ' gap=' + (mm.gapMax == null ? '?' : mm.gapMax) + 'ms'
        + ' dec=' + (mm.decMs == null ? '?' : mm.decMs) + 'ms'
        + ' pongAge=' + mm.pongAge + 'ms'
        + ' drift=' + mm.drift + 'ms'
        + ' vf=' + (mm.vfLive == null ? '?' : mm.vfLive)
        + (mm.glLost ? ' GL=LOST' : '')
        + heapStr()
        + (mm.bwSwitches ? ' bwSw=' + mm.bwSwitches + (mm.bwReason ? ' [' + mm.bwReason + ']' : '') : '');
}

// Main-thread JS heap (Chrome-only, non-standard). A steady climb over a drive
// = a page-side leak; pairs with the worker `vf` counter (GPU VideoFrames) to
// tell a JS-heap leak from a GPU-frame leak. '' when the API is unavailable.
function heapStr() {
    try {
        if (performance && performance.memory && performance.memory.usedJSHeapSize) {
            return ' heap=' + Math.round(performance.memory.usedJSHeapSize / 1048576) + 'MB';
        }
    } catch (e) { /* unsupported */ }
    return '';
}

function handleWorkerMetrics(mm) {
    metricsRing.push(mm);
    if (metricsRing.length > METRICS_MAX) {
        metricsRing = metricsRing.slice(metricsRing.length - METRICS_MAX);
    }

    const nowMs = Date.now();
    if (nowMs - lastMetricsPersistAt > 5000) {
        lastMetricsPersistAt = nowMs;
        try {
            localStorage.setItem(METRICS_KEY, JSON.stringify(metricsRing));
        } catch (e) {
            metricsRing = metricsRing.slice(Math.floor(metricsRing.length / 2));
            try { localStorage.setItem(METRICS_KEY, JSON.stringify(metricsRing)); } catch (e2) { /* give up */ }
        }
    }

    if (debugMetricsLine) {
        debugMetricsLine.textContent = formatMetrics(mm);
    }

    // Every 30 s, drop a summary into the persistent event log so the saved
    // history shows the TREND (was the backlog growing before the disconnect?).
    if (nowMs - lastMetricsSummaryAt > 30000) {
        lastMetricsSummaryAt = nowMs;
        appendDebugLog({ ts: nowMs, msg: formatMetrics(mm) });
    }
}

// Dedicated worker listener so connection logs and metrics are captured even
// before the main message handler is wired in postWorkerMessages(). A Worker
// can have several message listeners; both fire.
demuxDecodeWorker.addEventListener('message', (e) => {
    if (e && e.data && e.data.hasOwnProperty('debugLog')) {
        appendDebugLog(e.data.debugLog);
    }
    if (e && e.data && e.data.hasOwnProperty('metrics')) {
        handleWorkerMetrics(e.data.metrics);
        // The WebGL context came back after all while the page was waiting for internet
        // to reload for a fatal freeze: drop that reload. glLost alone decides: on a
        // still Android Auto screen no frame is drawn for long after the restore.
        if (e.data.metrics.glLost === false && reloadWait
            && String(reloadWait.reason).indexOf('fatal freeze') === 0) {
            reloadWait.cancel();
            isWaitingForReload = false;
            hideErrorOverlay();
        }
    }
});

// Best-effort hardware fingerprint. The browser cannot read the real Tesla
// "HW2/3/4" label, but the MCU generation (what decides WebCodecs vs Broadway)
// is inferable: QtCarBrowser/no-WebCodecs = MCU1; the WebGL UNMASKED_RENDERER
// (Tegra/Intel/AMD) + core count separate MCU1/MCU2/MCU3. Logged once so the
// field correlates the Broadway/choppy issue with the hardware. All guesses are
// marked '?' — never asserted as fact.
function getWebglRenderer() {
    try {
        const c = (typeof OffscreenCanvas !== 'undefined') ? new OffscreenCanvas(1, 1) : document.createElement('canvas');
        const gl = c.getContext('webgl') || c.getContext('experimental-webgl');
        if (!gl) return 'no-webgl';
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        if (!ext) return 'renderer-hidden';
        return gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) + ' | ' + gl.getParameter(ext.UNMASKED_VENDOR_WEBGL);
    } catch (e) { return 'err:' + e.message; }
}

function guessMcu(ua, renderer, cores, hasWebCodec) {
    const r = (renderer || '').toLowerCase();
    const u = (ua || '').toLowerCase();
    // MCU1: QtCarBrowser has no WebCodecs; its GPU is the Tegra (NOT a desktop
    // GeForce). Match 'tegra' specifically so a dev box with a GeForce is not
    // mislabelled MCU1.
    if (/qtcarbrowser/.test(u) || !hasWebCodec || /tegra/.test(r)) return 'MCU1?(Tegra/no-WebCodecs)';
    if (/amd|radeon/.test(r)) return 'MCU3?(Ryzen/HW4)';
    if (/intel|atom|hd graphics|uhd graphics/.test(r)) return 'MCU2?(Intel)';
    // Desktop GPUs (dev runs) — Teslas never ship a discrete GeForce.
    if (/geforce|rtx|gtx|quadro/.test(r)) return 'non-Tesla?(desktop GPU, dev run)';
    if (cores >= 6) return 'MCU3?(cores=' + cores + ')';
    if (cores > 0) return 'MCU2?(cores=' + cores + ')';
    return 'unknown';
}

function logHardwareFingerprint() {
    try {
        const ua = navigator.userAgent || '';
        const cores = navigator.hardwareConcurrency || 0;
        const mem = navigator.deviceMemory || '?';
        const renderer = getWebglRenderer();
        const hasWebCodec = (typeof VideoDecoder !== 'undefined');
        const guess = guessMcu(ua, renderer, cores, hasWebCodec);
        appendDebugLog({ ts: Date.now(), msg: 'hw: ' + guess
            + ' | cores=' + cores + ' mem=' + mem
            + ' webcodec=' + (hasWebCodec ? 'yes' : 'no')
            + ' screen=' + (window.screen ? (screen.width + 'x' + screen.height) : '?')
            + ' dpr=' + (window.devicePixelRatio ? Math.round(window.devicePixelRatio * 100) / 100 : '?')
            + ' gpu="' + renderer + '"'
            + ' ua="' + ua + '"' });
    } catch (e) { /* fingerprint must never break the page */ }
}

// Session marker (separates one drive/session from the next in the saved log),
// then show the panel if ?debug is present.
appendDebugLog({ ts: Date.now(), msg: '=== page loaded (' + (debugPanelEnabled ? 'debug panel ON' : 'logging only') + ') ===' });
logHardwareFingerprint();
if (debugPanelEnabled) {
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', ensureDebugPanel);
    } else {
        ensureDebugPanel();
    }
}
