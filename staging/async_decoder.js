// Cache-busting : recupere le "?v=N" transmis via l'URL de ce worker (depuis
// main.js) et le propage aux dependances chargees ici, pour qu'un bump de
// version dans index.html invalide aussi Decoder.js / binary_touch_protocol.js.
var ASSET_VERSION = (function () {
    try {
        var v = new URLSearchParams(self.location.search).get('v');
        return v ? ('?v=' + v) : '';
    } catch (e) {
        return '';
    }
})();
importScripts("Decoder.js" + ASSET_VERSION);
importScripts("binary_touch_protocol.js" + ASSET_VERSION);

// ========== Constants and Variable Declarations ==========

const MAX_TEXTURE_POOL_SIZE = 5;
let pendingFrames = [],
    underflow = true,
    night = false,
    frameTimes = [],
    runtime = 0,
    frameCounter = 0,
    sps, decoder = null, socket, height, width, port, gl, heart = 0,
    glCanvas = null, // OffscreenCanvas ref, kept so the GL context can be re-fetched after a loss
    glContextLost = false, // True between webglcontextlost and webglcontextrestored — render is paused
    glContextLostAt = 0, // Wall-clock of the last context loss (for the restore-latency log + watchdog)
    // B1 control channel: when the phone advertises controlChannelPort (build 66+),
    // a SECOND WebSocket carries PING/PONG + binary touch so they don't queue behind
    // bulk H.264 video. Both stay falsy/null on older phones ⇒ single-socket legacy path.
    controlChannelPort = null, controlSocket = null,
    b1Param = null, // ?b1 override ("1" on / "0" off) relayed by main.js INIT — see the B1 gate below
    frameCounterTimer = 0,
    broadwayDecoder = null,
    lastheart = 0, pongtimer, frameRate,
    lastPongAt = 0, // Timestamp of the last server PONG sentinel (unittype 31)
    lastFrameAt = 0, // Timestamp of the last decoded video frame (unittype 1/5)
    framesThisConn = 0, // Video frames seen on the CURRENT connection — arms the video-starve watchdog (F1)
    videoStarveStrikes = 0, // Escalation strikes of the video-starve watchdog (B1 only)
    lastVideoPongAt = 0, // Timestamp of the last PONG sentinel received on the VIDEO socket (starve probe answer)
    videoProbeSentAt = 0, // Wall-clock of the pending video-socket PING probe (0 = none pending)
    videoIdleVerifiedAt = 0, // Wall-clock of the last probe the video socket answered while frames were idle
    videoIdleLogged = false, // The "static screen" line was written for the current idle episode
    starveReprimedThisConn = false, // START + REQUEST_KEYFRAME already sent once on THIS connection (each is a phone-side analytics event)
    controlCycledAt = 0, // Wall-clock of the last zombie-control-socket cycle (F4)
    debugMode = false, // Relayed by main at INIT (?debug / phone debug flag) — gates per-frame telemetry (R5b)
    glEscalated = false, // F3: fatalFreeze already posted for the current GL loss
    controlReopenScheduled = false, // F10: a control-socket reopen timer is already pending
    lastHeartbeatAt = 0, // Wall-clock of the last heartbeat() tick — detects Worker suspension (WebView backgrounded during a call)
    pageHidden = false, // Mirror of document.visibilityState, relayed by main.js (action VISIBILITY)
    lastVisibilityHiddenAt = 0, // Wall-clock of the last hidden transition — corroborates a suspension
    resumeStrikes = 0, // Consecutive resumeAfterSuspend re-primes that produced NO fresh PONG
    lastResumeAt = 0, // Wall-clock of the last resumeAfterSuspend re-prime
    skippingStale = false, // True while draining+dropping the post-suspend backlog (skip-to-latest)
    skipStaleStartAt = 0, // Wall-clock when the current skip-to-latest drain began
    skipStaleDropped = 0, // Frames dropped during the current skip-to-latest drain
    lastSkipArrivalAt = 0, // Wall-clock of the last frame seen while skipping (live-cadence probe)
    connectTimeout = null, // Watchdog handle for a WebSocket stuck in CONNECTING
    isServerShuttingDown = false, // 🚨 Flag pour indiquer que le serveur s'arrête
    firstVideoFrameReceived = false; // Flag to track first video frame

const texturePool = [];

// ── Pipeline metrics (1 Hz sampler, relayed to main.js → ?debug panel) ──────
// Answers WHERE display latency accumulates, stage by stage:
//   rxFrames/rxBytes   arrival rate into the worker (counted at message entry)
//   decOut             frames the decoder actually output
//   rendered           frames drawn to the canvas
//   dq / pf gauges     decoder internal queue / pendingFrames render queue
//   tickDriftMax       worker event-loop health (heartbeat lateness beyond 1 s)
//   pingsSent-pongsRx  PONG deficit. PINGs go uplink (uncongested), the phone
//                      replies immediately, and PONGs are FIFO with video on the
//                      downlink — so at 1 ping/s the deficit ≈ SECONDS of backlog
//                      sitting upstream of the worker (phone outQueue + TCP
//                      buffers + worker inbox). The single number that separates
//                      "lag lives upstream" from "lag lives in decode/render".
const m = {
    rxFrames: 0, rxBytes: 0, decOut: 0, rendered: 0,
    totalRxFrames: 0, totalRendered: 0,
    pingsSent: 0, pongsRx: 0,
    tickDriftMax: 0,
    // Stage discriminators (upstream stall vs browser decode bottleneck):
    //   gapMax   longest silence between two arriving frames in the window. Big
    //            gap = the SOURCE stalled (phone throttled / TCP), then bursts.
    //   decMs    synchronous ms the worker spent inside decode() this window.
    //            ~0 on WebCodecs (async submit), real on Broadway (software,
    //            on-thread) → a big decMs with a big drift = browser-bound.
    //   so a burst with gapMax≈0 + decMs high = browser can't keep up; a burst
    //            with gapMax in the seconds = frames batched upstream.
    gapMax: 0, decMs: 0, lastArrivalAt: 0,
    // Net WebCodecs VideoFrame balance (created minus closed). A VideoFrame is
    // GPU-backed and MUST be closed; if this climbs over time it is a frame leak
    // (the prime suspect for a Tesla resource-watchdog tab suspend/kill). Stays
    // ~0 in steady state; surfaced as `vf=` in the ?debug line.
    vfLive: 0,
    // #557: never reset (unlike the 1 Hz window counters), so a freeze can be measured as
    // the difference from the last paint. cumUnpainted = frames that left the render queue
    // without reaching the canvas (GL context lost, draw threw).
    cumDec: 0, cumUnpainted: 0,
};

// ── Picture freezes (#557) ───────────────────────────────────────────────────
// What the driver sees: the canvas has not changed for FREEZE_MS while it should have.
// Two ways to get there, told apart by `cause`:
//   no_paint  frames keep arriving but none is painted (decoder wedged, GL lost, render
//             loop stuck). The phone side looks healthy, which is why the field case of
//             #557 left no trace: the soft-stall badge only fires when no byte arrives.
//   no_data   the link is silent (soft stall badge) or down (reconnect cycle).
// A static Android Auto screen sends no frame and keeps the link alive: never a freeze.
// The worker reports each freeze to main.js, which adds what is on screen and relays
// the record to the phone (CLIENT_EVENT kind "freeze"), or keeps it across a reload.
const FREEZE_MS = 2000;
let lastPaintAt = 0;      // last frame painted on the canvas, 0 before the first one
let unpaintedSince = 0;   // first frame that arrived after lastPaintAt, 0 = none
let paintedSinceAck = 0;  // images painted since the last ACK (#685)
let freeze = null;        // the freeze in progress: {since, cause}
const atLastPaint = { rx: 0, dec: 0, unpainted: 0 };

// Diagnostic flag (?webcodec=1): force WebCodecs and DISABLE the Broadway
// demotion — on any decoder error, recreate the hardware decoder instead of
// falling to software. Lets us A/B whether Broadway is the cause of the field
// choppiness, and doubles as the prototype of the real "recoverable fallback".
let forceWebCodec = false;
let wcRecoverAt = 0, wcRecoverCount = 0;

// WebCodecs frame-ordering gate. A VideoDecoder MUST receive configure() (from
// the SPS) and then a key frame (IDR) before any delta (P) frame, or decode()
// throws "Cannot call 'decode' on an unconfigured codec" / "A key frame is
// required after configure()". On a reconnect the stream resumes mid-GOP, so
// in-flight P-frames arrive before the re-sent SPS+IDR. Without this gate those
// P-frames crash the hardware decoder and we wrongly demote to Broadway (the
// field root cause). true = drop P-frames and pull a keyframe until the first
// IDR after (re)configure has decoded.
let awaitingKeyframe = true;
let lastKeyframeReqAt = 0;

// #711: that first IDR may never come. Android Auto sends one when the video starts and none after:
// REQUEST_KEYFRAME brings nothing (#367), and START on a running stream only repeats the codec
// config. The gate then held every frame for good, behind a link that looked healthy. So it is not
// closed without need (configuredSps), and it does not stay closed: heartbeat() reconnects, which
// restarts the video, when no IDR came keyframeWaitMs after the first frame held.
const KEYFRAME_WAIT_MS = 3000;
const KEYFRAME_WAIT_MAX_MS = 60000;
let configuredSps = null;                   // the SPS the decoder was last configured with
let keyframeWaitSince = 0;                  // first frame held since the last IDR, 0 = none
let keyframeWaitMs = KEYFRAME_WAIT_MS;      // doubled by each reconnect that brings no IDR

function maybeRequestKeyframe() {
    const now = Date.now();
    if (keyframeWaitSince === 0) { keyframeWaitSince = now; }
    if (now - lastKeyframeReqAt < 1000) { return; }   // the phone caps at 2s anyway
    lastKeyframeReqAt = now;
    try {
        if (socket && socket.readyState === WebSocket.OPEN) {
            socket.sendObject({action: "REQUEST_KEYFRAME"});
        }
    } catch (e) { /* next drop retries */ }
}

/**
 * Relays one connection-lifecycle log line to the main thread. A Worker has no
 * localStorage, so the main thread persists these and renders the ?debug panel.
 * Only INFREQUENT connection events go through here (open / close / reconnect /
 * shutdown / first-frame / decoder fallback) — never per-frame or per-ping — so
 * the saved history stays a few KB and never floods.
 */
function debugLog(msg) {
    try {
        self.postMessage({ debugLog: { ts: Date.now(), msg: String(msg) } });
    } catch (e) { /* logging must never break the stream */ }
}

// ========== WebSocket Reconnection Management ==========
let isReconnecting = false; // Flag pour éviter les tentatives de reconnexion multiples
let reconnectionAttempt = 0; // Compteur de tentatives de reconnexion
let reconnectionTimeout = null; // Référence au timeout de reconnexion
let forceReconnectPending = false; // True between forceReconnect() and socketClose()
// Soft stall (#377): wall-clock of the last byte before the current stall, 0 when
// no stall is in progress. lastDataAt is the last binary message on any socket.
let stallStartedAt = 0;
let lastDataAt = 0;
// Start of the silence that led to the current reconnect cycle (kept across retries).
let silentSince = 0;
// Connection telemetry relayed to the phone (action CLIENT_EVENT), which turns it
// into PostHog events: the page has no PostHog of its own. Only sent to a phone
// whose discovery answer advertises clientEvents, so an older phone never sees an
// action it does not know. Bounded: a long outage cannot grow it.
let clientEventsEnabled = false;
let clientEventQueue = [];
// A touch gesture whose DOWN reached the socket and whose last finger is not up yet. On a
// frozen picture new DOWN/MOVE are dropped (TCP would deliver them late, onto whatever the
// screen shows by then); only the UP/CANCEL that closes an open gesture goes through.
let touchGestureOpen = false;
// A gesture whose DOWN was dropped: the rest of it is dropped too, up to its last finger,
// so the phone never gets a MOVE or an UP for a touch it did not see begin.
let touchGestureDropped = false;
// The picture counts as frozen for touch well before the badge: the phone sends a frame or
// a PONG at least every second, so 1.5 s without a byte is already a link that is not
// answering. Waiting for the 3 s badge let the taps of those 3 s through, delivered late.
const TOUCH_FREEZE_MS = 1500;
// Last PONG on the B1 control socket alone (lastPongAt also counts the video socket's).
let lastControlPongAt = 0;
const CLIENT_EVENT_QUEUE_MAX = 8;
// A link that answers again is not a picture that is back. Between the first byte after a
// stall and the first live frame, the "recovered" message owed to the page waits here (the
// page keeps its badge); videoResumeTimer reconnects when no live frame follows.
let pendingRecovered = null;
let videoResumeTimer = null;
// The frames the phone wrote before and during the stall come first on the video socket, and
// they can hold an IDR of their own. The phone answers a PING on the socket it came from and
// in order, so the first PONG on the video socket after the recovery marks the end of that
// backlog: the IDR behind it is the one the re-prime asked for.
let backlogDrained = false;
const SOFT_RECONNECTION_THRESHOLD = 5; // Attempts after which only the UI message changes — reconnection never stops
const BASE_RECONNECTION_DELAY = 2000; // Délai de base en ms (2 secondes)
const MAX_RECONNECTION_DELAY = 30000; // Délai maximum en ms (30 secondes)
const FAST_RETRY_WINDOW_MS = 120000;  // An outage younger than this retries at most FAST_RETRY_MAX_DELAY apart
const FAST_RETRY_MAX_DELAY = 4000;
// Liveness watchdog budgets (#377, #329). The phone-to-car Wi-Fi stalls for a
// few seconds on handovers and interference, and a stall is not a disconnect.
// PostHog, 2.8.2, 24 to 30 Nov 2026: 18 % of all stream closes were this
// watchdog firing at 3 s, and after 64 % of them the very first reconnect
// attempt reached the phone again (median 3 s), i.e. the link was alive.
// So the budget has two stages:
//   - SOFT_STALL_TIMEOUT: no binary data at all (video OR PONG) for 3 s. The
//     socket stays open; the page shows a discreet "reconnecting" badge over the
//     last picture and sends a probe PING. Any byte from the phone clears it.
//   - NO_DATA_TIMEOUT: still nothing after 8 s. Only then is the socket closed
//     (code 4001) and the in-place reconnect started.
// The suspension guard (SUSPEND_THRESHOLD_HIDDEN < SOFT_STALL_TIMEOUT) still runs
// first at both stages, so a frozen Worker is re-primed instead of reconnected.
const SOFT_STALL_TIMEOUT = 3000;      // No binary data for this long ⇒ badge + probe PING, socket kept
const NO_DATA_TIMEOUT = 8000;         // No binary data for this long ⇒ close (4001) and reconnect
const PONG_TIMEOUT = 12000;           // No PONG sentinel for this long while video flows ⇒ dead control channel
const VIDEO_RESUME_TIMEOUT = 3000;    // Link back after a stall but no live frame by then ⇒ reconnect (a fresh connection always gets an IDR)
const CLOSE_HANDSHAKE_WAIT_MS = 1500; // A forced close not acknowledged by then: reconnect without the 'close' event
// F4 keeps its own, shorter budget: under B1 touch rides the control socket, so a zombie
// control socket (video fresh, no PONG) is cycled after 6 s as before; only the reconnect
// fallback waits for PONG_TIMEOUT.
const CONTROL_ZOMBIE_TIMEOUT = 6000;
const VIDEO_STARVE_TIMEOUT = 4000;    // B1 only: frames stopped this long (PONG still fresh) ⇒ probe the video socket; reconnect only if it stays silent (F1)
// Suspension detection (WebView backgrounded during a phone call: timers freeze,
// the PONG/data gap is sleep time, so we re-prime instead of reconnecting).
// Two tiers, because heartbeat-tick drift alone CANNOT distinguish a frozen
// Worker from a CPU-starved-but-alive one — and a starved loop under heavy
// decode routinely shows 2-4 s of drift. Treating that as "suspended" suppressed
// every liveness watchdog while latency piled up (the 2.6.0 field regression):
// - drift > SUSPEND_THRESHOLD_HIDDEN AND main.js reported the page hidden
//   during the gap ⇒ trust it, it is a real backgrounding.
// - no visibility signal ⇒ only a drift > SUSPEND_THRESHOLD is credible
//   (a real freeze lasts the duration of the call, far beyond any decode stall).
const SUSPEND_THRESHOLD_HIDDEN = 2000;
const SUSPEND_THRESHOLD = 8000;
// A re-prime is only believable if the previous one actually revived the channel
// (a fresh PONG arrived since). After this many consecutive re-primes without
// one, stop assuming "suspension" and force the in-place reconnect — that drop
// is also what discards the stale video queued in the TCP buffers, resetting
// any accumulated display latency.
const SUSPEND_RESUME_MAX_STRIKES = 2;

// Skip-to-latest after a suspension. The phone NEVER flow-controls the browser
// (MediaSocketServer.send is fire-and-forget — confirmed in the Android source),
// so a worker freeze leaves a backlog of stale frames piled in the phone's WS
// out-queue + TCP buffers. Plainly re-priming REPLAYS that backlog: the worker
// decodes+draws seconds of stale video (a visible fast-forward on a fast decoder,
// and permanent lag on a decode-bound MCU that can't outrun the live 30 fps).
// The backlog carries periodic IDRs, so an awaitingKeyframe gate alone clears on
// the first stale IDR and replays the rest. Instead we DROP every arriving frame
// while they stream back-to-back (the backlog drains far faster than live), then
// resume the moment arrivals slow to the live cadence and pull one fresh keyframe.
const SKIP_LIVE_GAP_MS = 25;     // inter-arrival gap meaning "caught up to live" (live ≈ 33 ms @30 fps; backlog ≈ sub-10 ms)
const SKIP_MIN_DROPPED = 5;      // require a short back-to-back burst before trusting a live-gap (ignore a lone first frame)
const SKIP_MAX_MS = 2000;        // safety cap: never drop longer than this, even if the cadence never settles

// The phone re-randomises the WebSocket port on every service start; the stable
// HTTP discovery endpoint is served on this fixed port range.
const DISCOVERY_PORT_BASE = 8081;
const DISCOVERY_PORT_COUNT = 5;

// ========== Binary Touch Protocol ==========
/**
 * COMPRESSION BINAIRE DES TOUCH EVENTS
 *
 * Les événements tactiles (MULTITOUCH_DOWN, MULTITOUCH_MOVE, MULTITOUCH_UP)
 * sont automatiquement encodés en format binaire avant envoi au serveur.
 *
 * Avantages:
 * - Réduction de ~90% de la bande passante (120 bytes → 12 bytes)
 * - Latence réduite sur gestures rapides
 *
 * Format binaire:
 * [1 byte: action] [1 byte: count] [6 bytes par touch] [4 bytes: timestamp delta]
 *
 * Pour activer les logs debug: Changer BINARY_TOUCH_DEBUG à true ci-dessous
 */

const BINARY_TOUCH_DEBUG = false; // Mettre à true pour voir les statistiques de compression

// Instance de l'encodeur binaire pour les touch events
let binaryTouchEncoder = null;

// Initialiser l'encodeur au premier usage
function initBinaryTouchEncoder() {
    if (!binaryTouchEncoder) {
        binaryTouchEncoder = new BinaryTouchEncoder();
        console.log('[BinaryTouch] Encoder initialized - Binary touch compression enabled');
        console.log('[BinaryTouch] Expected compression: ~90% (120 bytes → 12 bytes per event)');
    }
}

// ========== Utility Functions ==========

function isPowerOf2(value) {
    return (value & (value - 1)) == 0;
}

function appendByteArray(buffer1, buffer2) {
    const tmp = new Uint8Array((buffer1.byteLength | 0) + (buffer2.byteLength | 0));
    tmp.set(buffer1, 0);
    tmp.set(buffer2, buffer1.byteLength | 0);
    return tmp;
}

// ========== Frame Functions ==========

function updateFrameCounter() {
    frameTimes[runtime] = frameCounter;
    frameRate = Math.round((frameCounter - frameTimes[runtime - 10]) / 10);
    // F7: only runtime and runtime-10 are ever read — drop the older entries so
    // the array stops growing ~36k entries per 10h drive.
    delete frameTimes[runtime - 11];
    runtime++;

    // 1 Hz pipeline sample for the ?debug panel. Cheap: a handful of integers.
    const nowMs = Date.now();
    try {
        self.postMessage({ metrics: {
            ts: nowMs,
            rxFps: m.rxFrames,
            decFps: m.decOut,
            renFps: m.rendered,
            rxKBps: Math.round(m.rxBytes / 1024),
            dq: decoder !== null ? decoder.decodeQueueSize : -1,
            pf: pendingFrames.length,
            backlog: m.totalRxFrames - m.totalRendered,
            pongDef: m.pingsSent - m.pongsRx,
            pongAge: lastPongAt ? (nowMs - lastPongAt) : -1,
            frameAge: lastFrameAt ? (nowMs - lastFrameAt) : -1,
            drift: m.tickDriftMax,
            path: decoder !== null ? 'wc' : (broadwayDecoder !== null ? 'bw' : '-'),
            gapMax: m.gapMax,
            decMs: m.decMs,
            bwSwitches: m.bwSwitches || 0,
            bwReason: m.bwReason || '',
            vfLive: m.vfLive,
            glLost: glContextLost,
        }});
    } catch (e) { /* metrics must never break the stream */ }
    m.rxFrames = 0; m.rxBytes = 0; m.decOut = 0; m.rendered = 0;
    m.tickDriftMax = 0; m.gapMax = 0; m.decMs = 0;
}

// ========== WebGL and Canvas Functions ==========

function getTexture(gl) {
    if (texturePool.length > 0) return texturePool.pop();
    return gl.createTexture();
}

function releaseTexture(gl, texture) {
    if (texturePool.length < MAX_TEXTURE_POOL_SIZE) {
        texturePool.push(texture);
    } else {
        gl.deleteTexture(texture);
    }
}

function drawImageToCanvas(image) {
    const texture = getTexture(gl);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    //gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);

    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, image);

    if (isPowerOf2(width) && isPowerOf2(height)) {
        gl.generateMipmap(gl.TEXTURE_2D);
    }

    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLES, 0, 6);

    gl.bindTexture(gl.TEXTURE_2D, null);
    releaseTexture(gl, texture);

    if (image.close) {
        image.close();
        m.vfLive--;
    }
}

function createShader(gl, type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    const success = gl.getShaderParameter(shader, gl.COMPILE_STATUS);
    if (success) {
        return shader;
    }
    console.log(gl.getShaderInfoLog(shader));
    gl.deleteShader(shader);
}

// reason: WHICH of the WebCodecs->Broadway demotion gates fired. Logged + kept
// so the field tells us why a capable browser dropped to software decode (the
// fallback is one-way and sticky until reload — see #latency-regression-260).
function switchToBroadway(reason) {
    const why = reason || 'unspecified';

    // ?webcodec=1: never demote to software. Recreate the hardware decoder and
    // pull a fresh keyframe instead. A storm guard (>8 recoveries / 10 s) lets a
    // genuinely broken WebCodecs fall through to Broadway so the tab is not
    // bricked. Only when WebCodecs exists at all (MCU1 has none).
    if (forceWebCodec && typeof VideoDecoder !== 'undefined') {
        const now = Date.now();
        if (now - wcRecoverAt > 10000) { wcRecoverCount = 0; }
        wcRecoverAt = now;
        wcRecoverCount++;
        if (wcRecoverCount <= 8) {
            debugLog('wc-recover #' + wcRecoverCount + ' (forceWebCodec): ' + why);
            m.bwReason = 'wc-recover: ' + why;
            try {
                if (decoder && decoder.state !== 'closed') { try { decoder.close(); } catch (e) { /* already closed */ } }
                sps = undefined;
                createVideoDecoder();
                if (socket && socket.readyState === WebSocket.OPEN) {
                    socket.sendObject({action: "REQUEST_KEYFRAME"});
                }
                return;
            } catch (e) {
                debugLog('wc-recover failed, allowing Broadway: ' + (e && e.message ? e.message : e));
            }
        } else {
            debugLog('wc-recover storm (' + wcRecoverCount + '/10s) — allowing Broadway');
        }
    }

    console.log("Switching to broadway decoder: " + why);
    debugLog('decoder fallback → Broadway: ' + why);
    m.bwReason = why;
    m.bwSwitches = (m.bwSwitches || 0) + 1;
    decoder = null;
    awaitingKeyframe = true;    // it starts without any reference frame, like a fresh VideoDecoder

    broadwayDecoder = new Decoder({rgb: true});
    broadwayDecoder.onPictureDecoded = function (buffer){
        m.decOut++;
        m.cumDec++;
        pendingFrames.push(buffer)
        if(underflow) {
            renderFrame();
        }
    }
}

/**
 * Creates a fresh WebCodecs VideoDecoder. Extracted so the decoder can be
 * recreated on reconnect — a decoder wedged on a partial GOP from before the
 * drop would otherwise stay wedged after it.
 */
function createVideoDecoder() {
    // A fresh decoder is unconfigured and needs SPS (configure) then an IDR
    // before any P-frame — gate P-frames until that first keyframe lands.
    awaitingKeyframe = true;
    decoder = new VideoDecoder({
        output: (frame) => {
            m.decOut++;
            m.cumDec++;
            m.vfLive++;   // GPU-backed; must be closed in drawImageToCanvas/reset
            pendingFrames.push(frame);
            if (underflow) {
                renderFrame();
            }
        },
        error: (e) => {
            switchToBroadway('error-cb: ' + (e && e.message ? e.message : e))
        },
    });
}

// Rebuild the entire WebGL pipeline (shaders, program, buffers, attribs) on the
// CURRENT `gl`. Extracted from initCanvas so the webglcontextrestored handler can
// re-run it on a fresh context after a loss (the shaders/buffers/textures of the
// lost context are all invalid). Texture pool is cleared by the caller.
function setupGlPipeline() {
    const vertexSource = `
        attribute vec2 a_position;
        attribute vec2 a_texCoord;
        varying vec2 v_texCoord;
        void main() {
            gl_Position = vec4(a_position, 0, 1);
            v_texCoord = a_texCoord;
        }
    `;
    const fragmentSource = `
        precision mediump float;
        uniform sampler2D u_image;
        varying vec2 v_texCoord;
        void main() {
            gl_FragColor = texture2D(u_image, v_texCoord);
        }
    `;

    const vertexShader = createShader(gl, gl.VERTEX_SHADER, vertexSource);
    const fragmentShader = createShader(gl, gl.FRAGMENT_SHADER, fragmentSource);

    const program = gl.createProgram();
    gl.attachShader(program, vertexShader);
    gl.attachShader(program, fragmentShader);
    gl.linkProgram(program);

    positionLocation = gl.getAttribLocation(program, "a_position");
    texcoordLocation = gl.getAttribLocation(program, "a_texCoord");

    positionBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, positionBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1.0, -1.0, 1.0, -1.0, -1.0, 1.0, -1.0, 1.0, 1.0, -1.0, 1.0, 1.0]), gl.STATIC_DRAW);

    texcoordBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, texcoordBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0.0, 1.0, 1.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 1.0, 1.0, 0.0]), gl.STATIC_DRAW);

    gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
    gl.clearColor(0.0, 0.0, 0.0, 0.0);
    gl.useProgram(program);
    gl.enableVertexAttribArray(positionLocation);
    gl.bindBuffer(gl.ARRAY_BUFFER, positionBuffer);
    gl.vertexAttribPointer(positionLocation, 2, gl.FLOAT, false, 0, 0);
    gl.enableVertexAttribArray(texcoordLocation);
    gl.bindBuffer(gl.ARRAY_BUFFER, texcoordBuffer);
    gl.vertexAttribPointer(texcoordLocation, 2, gl.FLOAT, false, 0, 0);
}

// WebGL context loss recovery. The Tesla browser drops the GL context under GPU
// memory pressure; WITHOUT preventDefault on the lost event the context is never
// restored, so renderFrame's draws silently no-op forever (data/PONG keep
// flowing, so no watchdog fires) and the picture freezes until the user reloads
// — the exact "freezes, never recovers, reload fixes it, but the log looks
// healthy" field symptom. preventDefault makes the loss recoverable; the restored
// handler rebuilds the pipeline and the next frame is painted.
function installGlContextHandlers(canvas) {
    glCanvas = canvas;
    canvas.addEventListener('webglcontextlost', (e) => {
        e.preventDefault();              // REQUIRED — without it the context never restores
        glContextLost = true;
        glContextLostAt = Date.now();
        texturePool.length = 0;          // textures belong to the lost context
        debugLog('WebGL context LOST — render paused, awaiting restore (reload-free recovery)');
    }, false);
    canvas.addEventListener('webglcontextrestored', () => {
        try {
            gl = canvas.getContext('webgl2');
            setupGlPipeline();
            glContextLost = false;
            glEscalated = false;
            // The decoder went on while nothing could be painted: the next frame is a whole
            // picture, no keyframe is needed (and none would come, #711).
            debugLog('WebGL context RESTORED after ' + (Date.now() - glContextLostAt) + 'ms — render resumed');
        } catch (err) {
            debugLog('WebGL restore failed: ' + (err && err.message ? err.message : err));
        }
    }, false);
    // Dormant test hook (bench only — nothing in the field invokes it): lets the
    // render repro force a context loss to validate the handlers. The extension
    // ref is grabbed from the LIVE context and kept, because getExtension() on an
    // already-lost context returns null (so restore must use the stored ref).
    let __glLoseExt = null;
    try { __glLoseExt = gl.getExtension('WEBGL_lose_context'); } catch (e) { /* unsupported */ }
    self.__debugLoseContext = () => { try { if (__glLoseExt) __glLoseExt.loseContext(); } catch (e) { /* ignore */ } };
    self.__debugRestoreContext = () => { try { if (__glLoseExt) __glLoseExt.restoreContext(); } catch (e) { /* ignore */ } };
    // #557 bench hook: the decoder takes no frame for a while (they still arrive) to provoke a
    // no_paint freeze, then all of them, as after a stall. None is lost: no keyframe is needed.
    let held = null;
    self.__debugHoldDecode = (on) => {
        const target = held ? held.target : (decoder || broadwayDecoder);
        if (on) {
            held = held || { target: target, decode: target.decode, frames: [] };
            target.decode = (frame) => { held.frames.push(frame); };
        } else if (held) {
            const { decode, frames } = held;
            held = null;
            target.decode = decode;
            frames.forEach((frame) => target.decode(frame));
        }
    };
}

function initCanvas(canvas, forceBroadway) {

    height = canvas.height;
    width = canvas.width;

    gl = canvas.getContext('webgl2');
    installGlContextHandlers(canvas);
    setupGlPipeline();

    if(!forceBroadway) {
        try {
            createVideoDecoder();
        } catch(e) {
            switchToBroadway('init-ctor-threw: ' + (e && e.message ? e.message : e));
        }
    } else {
        console.log("Forcing to broadway decoder")
        // forceBroadway=true means INIT chose Broadway: either ?broadway=1 (MCU1)
        // or the isWebCodecsWorkingWithDecode() probe failed/ timed out at startup.
        switchToBroadway('init-forced (probe-fail or ?broadway=1)');
    }

    startSocket();
}

// ========== Rendering and Decoder Functions ==========

async function renderFrame() {
    underflow = pendingFrames.length === 0;
    if (underflow) {
        return;
    }
    const frame = pendingFrames.shift();
    let painted = false;
    if (glContextLost || (gl && gl.isContextLost && gl.isContextLost())) {
        // Context is gone: drawing would silently no-op. Drop the frame (consume +
        // close it so it never leaks) without counting it as painted, so `ren`
        // truthfully reads 0 while the picture is frozen — the signal that used to
        // be hidden by counting failed draws as rendered.
        if (frame && frame.close) { try { frame.close(); m.vfLive--; } catch (e2) { /* already closed */ } }
    } else {
        try {
            drawImageToCanvas(frame);
            painted = true;
        } catch (e) {
            // A WebGL throw (e.g. context lost mid-draw) must NOT wedge the drain
            // loop: that would stop renderFrame while the decoder keeps producing
            // VideoFrames, leaking GPU memory until the tab is killed. Close the
            // frame here so it is never leaked, log once.
            if (frame && frame.close) { try { frame.close(); m.vfLive--; } catch (e2) { /* already closed */ } }
            console.error("drawImageToCanvas failed", e);
        }
    }
    // rendered = frames actually PAINTED (fps gauge stays honest when render dies);
    // totalRendered = frames CONSUMED from the queue (backlog math — a dropped
    // frame is consumed, so it counts here either way).
    if (painted) { m.rendered++; paintedSinceAck++; notePaint(); } else { m.cumUnpainted++; }
    m.totalRendered++;

    if (pendingFrames.length < 5) {
        // #685: the phone counts the painted images from these ACKs (SessionPaintedFps.java). One
        // ACK is one image; `n` says otherwise: the images acknowledged together after a backlog,
        // or 0 for an image that never reached the canvas. A phone before 2.9.2 ignores it.
        const n = paintedSinceAck;
        paintedSinceAck = 0;
        socket.sendObject(n === 1 ? {action: "ACK"} : {action: "ACK", n: n});
    }
    // Counted for every driver: frameRate feeds the fps of each PING, which the phone
    // reports in its session stats. R5b below only gates the debug message.
    frameCounter++;
    try {
        // R5b (audit 2026-07-07): this per-frame postMessage crossed the
        // worker->main boundary 30-60x/s for the whole drive, and main's only
        // consumer is the ?debug log line. The 1 Hz metrics pipeline carries
        // diagnostics for everyone else.
        if (debugMode) self.postMessage({
            fps: frameRate,
            decodeQueueSize: decoder !== null ? decoder.decodeQueueSize : 0,
            pendingFrames: pendingFrames.length
        });
    } catch (e) {
        self.postMessage({error: e});
    }
    renderFrame();
}

function separateNalUnits(event){
    let i = -1;
    return event
        .reduce((output, value, index, self) => {
            if (value === 0 && self[index + 1] === 0 && self[index + 2] === 0 && self[index + 3] === 1) {
                i++;
            }
            if (!output[i]) {
                output[i] = [];
            }
            output[i].push(value);
            return output;
        }, [])
        .map(dat => Uint8Array.from(dat));
}

/**
 * Promote the connection overlay to stage 3 and dismiss it — fired ONCE, the
 * first time an IDR keyframe is actually handed to a decoder. This lives here
 * (not in handleVideoMessage) on purpose: a message-level first-NAL sniff misses
 * the keyframe whenever the encoder packs SPS/PPS/AUD ahead of the IDR in the
 * SAME WebSocket message (observed on Redmi/PixelOS/LineageOS MediaCodec). Such a
 * message reaches the IDR through separateNalUnits→headerMagic→videoMagic, so
 * firing from videoMagic covers BOTH framings (IDR-as-own-message and SPS-led
 * keyframe) — the same blind spot the rx metric was moved here to fix (see the
 * "rx=0 while dec=30" note above).
 */
function notifyFirstVideoFrame() {
    if (firstVideoFrameReceived) return;
    firstVideoFrameReceived = true;
    console.log("First IDR keyframe decoded, notifying main thread");
    debugLog('stream live — first IDR keyframe decoded');
    self.postMessage({
        connectionProgress: {
            step: 3,
            message: '3/3 - First frame received!'
        }
    });
    self.postMessage({videoFrameReceived: true});
}

function videoMagic(dat){
    let unittype = (dat[4] & 0x1f);
    // Liveness anchor for the F1 video-starve watchdog (and the frameAge
    // metric): every real video NAL lands here, whether its message was led by
    // the IDR itself or by SPS/PPS/AUD (separateNalUnits→headerMagic path).
    // Counted even while skip-to-latest drops the backlog — arriving stale
    // frames still prove the video socket is alive.
    if (unittype === 1 || unittype === 5) {
        lastFrameAt = Date.now();
        framesThisConn++;
        videoStarveStrikes = 0;
        videoProbeSentAt = 0;
        videoIdleVerifiedAt = 0;
        if (videoIdleLogged) {
            videoIdleLogged = false;
            debugLog('video resumed after a static screen (same socket)');
        }
    }
    // Skip-to-latest drain: after a suspension we drop the stale backlog while it
    // streams back-to-back (sub-SKIP_LIVE_GAP_MS apart). The instant arrivals slow
    // to the live cadence we have caught up — stop dropping, force a keyframe and
    // gate P-frames until it decodes (a live P referencing dropped frames would
    // throw and demote to Broadway, so awaitingKeyframe here is load-bearing).
    if (skippingStale && (unittype === 1 || unittype === 5)) {
        const _n = Date.now();
        const gap = lastSkipArrivalAt ? (_n - lastSkipArrivalAt) : 0;
        lastSkipArrivalAt = _n;
        const drainedToLive = skipStaleDropped >= SKIP_MIN_DROPPED && gap >= SKIP_LIVE_GAP_MS;
        const capped = (_n - skipStaleStartAt) > SKIP_MAX_MS;
        // An IDR is where the phone restarts the picture (START and REQUEST_KEYFRAME of the
        // re-prime): on a calm screen it is the only frame that comes, dropping it left the
        // old picture up with nothing more to decode.
        const freshIdr = unittype === 5 && pendingRecovered !== null && backlogDrained;
        if (!drainedToLive && !capped && !freshIdr) {
            skipStaleDropped++;
            return; // drop this stale backlog frame — do NOT decode or count it
        }
        skippingStale = false;
        awaitingKeyframe = true;
        debugLog('skip-to-latest: dropped ' + skipStaleDropped + ' stale frames ('
            + (capped ? 'cap ' + SKIP_MAX_MS + 'ms' : freshIdr ? 'IDR' : 'live gap=' + gap + 'ms') + ') — resuming at live');
        maybeRequestKeyframe();
        // fall through: this first live frame is handled normally below (a P is
        // held by awaitingKeyframe; an IDR decodes and clears the gate).
    }
    // The IDR the re-prime asked for (behind the end-of-backlog mark): the picture restarts
    // here. A P-frame proves nothing, the tail of the backlog can pass the skip gate on a
    // pause between two bursts.
    if (pendingRecovered !== null && backlogDrained && unittype === 5) {
        confirmVideoResumed();
    }
    // Arrival metric counted HERE, not in handleVideoMessage: messages whose
    // first NAL is SPS/PPS/filler reach the decodable AU through headerMagic →
    // videoMagic, and a first-NAL sniff at message level undercounts them
    // (observed rx=0 while dec=30 in the bench repro).
    if (unittype === 1 || unittype === 5) {
        const _now = Date.now();
        if (m.lastArrivalAt !== 0) {
            const gap = _now - m.lastArrivalAt;
            if (gap > m.gapMax) { m.gapMax = gap; }
        }
        m.lastArrivalAt = _now;
        m.rxFrames++;
        m.totalRxFrames++;
        if (unpaintedSince === 0) {
            unpaintedSince = _now;
        }
    }
    const _dt0 = Date.now();
    if (unittype === 1) {
        if(decoder !== null) {
            if (decoder.state === 'closed') {
                switchToBroadway('decoder-closed-P');
            } else if (decoder.state !== 'configured' || awaitingKeyframe) {
                // P-frame before configure()/first keyframe (e.g. mid-GOP after a
                // reconnect). Decoding it would throw and demote us to Broadway —
                // drop it and pull a fresh IDR instead.
                maybeRequestKeyframe();
            } else {
                let chunk = new EncodedVideoChunk({
                    type: 'delta',
                    timestamp: 0,
                    duration: 0,
                    data: dat
                });
                try {
                    decoder.decode(chunk);
                } catch (e) {
                    console.error("Video decoder error", e);
                    switchToBroadway('decode-threw-P: ' + (e && e.message ? e.message : e));
                }
            }
        }

        if(broadwayDecoder !== null) {
            if (awaitingKeyframe) {
                maybeRequestKeyframe();
            } else {
                broadwayDecoder.decode(dat)
            }
        }
        m.decMs += Date.now() - _dt0;
        return;
    }

    if (unittype === 5) {
        // An IDR cannot be decoded without SPS/PPS; after a reconnect sps is
        // cleared and repopulated by the resent codec config (#80). If the
        // keyframe somehow arrives first, drop it rather than crash on
        // appendByteArray(undefined, …) — a later keyframe recovers the stream.
        if (!sps) {
            return;
        }
        let data = appendByteArray(sps, dat);
        let idrDecoded = false;
        if(decoder !== null) {
            if (decoder.state === 'closed') {
                switchToBroadway('decoder-closed-IDR');
            } else if (decoder.state !== 'configured') {
                // SPS seen but this (just-recreated) decoder is not configured
                // yet; wait for the configure() the re-sent SPS triggers.
                maybeRequestKeyframe();
            } else {
                let chunk = new EncodedVideoChunk({
                    type: 'key',
                    timestamp: 0,
                    duration: 0,
                    data: data
                });
                try {
                    decoder.decode(chunk);
                    // First key frame after (re)configure decoded: P-frames may flow.
                    awaitingKeyframe = false;
                    idrDecoded = true;
                } catch (e) {
                    console.error("Video decoder error", e);
                    switchToBroadway('decode-threw-IDR: ' + (e && e.message ? e.message : e));
                }
            }
        }

        if(broadwayDecoder !== null) {
            broadwayDecoder.decode(data)
            awaitingKeyframe = false;
            idrDecoded = true;
        }
        // Dismiss the waiting overlay only on a successfully decoded IDR (never a
        // P-frame, which decodes green without a preceding keyframe). Fired here
        // so it works regardless of whether the IDR arrived as its own message or
        // wrapped behind SPS/PPS in a single message — see notifyFirstVideoFrame.
        if (idrDecoded) {
            keyframeWaitSince = 0;
            keyframeWaitMs = KEYFRAME_WAIT_MS;
            notifyFirstVideoFrame();
        }
        m.decMs += Date.now() - _dt0;
    }
}

function sameBytes(a, b) {
    return b !== null && a.length === b.length && a.every((v, i) => v === b[i]);
}

function headerMagic(dat) {
    let unittype = (dat[4] & 0x1f);

    if (unittype === 7) {
        let config = {
            codec: "avc1.",
            codedHeight: height,
            codedWidth: width,
        }
        for (let i = 5; i < 8; ++i) {
            var h = dat[i].toString(16);
            if (h.length < 2) {
                h = '0' + h;
            }
            config.codec += h;
        }
        sps = dat;
        if(decoder !== null) {
            // The phone repeats this config on every START, the one the page sends after 4 s of a
            // still screen included (#711). The decoder already runs on it: configuring again would
            // drop its reference frames and hold every P-frame for an IDR that does not follow.
            if (decoder.state === 'configured' && sameBytes(dat, configuredSps)) {
                return;
            }
            try {
                decoder.configure(config);
                configuredSps = dat;
                // After configure() WebCodecs requires a key frame before any
                // delta frame — hold P-frames until the next IDR decodes.
                awaitingKeyframe = true;
            } catch (exc) {
                switchToBroadway('configure-threw: ' + (exc && exc.message ? exc.message : exc));
            }
        }

        return;
    }
    else if (unittype === 8) {
        // A PPS that arrives before its SPS (first NAL after a reconnect reset sps)
        // cannot be used: appending it to undefined threw an uncaught TypeError. Drop
        // it, the phone re-sends SPS + PPS + IDR on the keyframe request that follows.
        if (sps) {
            sps = appendByteArray(sps, dat);
        }
    }
    else
        videoMagic(dat);
}

// ========== Socket and Message Handling ==========

/**
 * True when this Worker was suspended/throttled — the heartbeat interval stopped
 * ticking for longer than normal jitter. Happens when the Tesla backgrounds the
 * WebView during a phone call: timers freeze, so the PONG/data gap that piles up
 * is sleep time, not a dead channel. The socket is usually still OPEN on resume.
 */
function workerWasSuspended() {
    if (lastHeartbeatAt === 0) {
        return false;
    }
    const drift = Date.now() - lastHeartbeatAt;
    if (drift <= SUSPEND_THRESHOLD_HIDDEN) {
        return false;
    }
    // Corroborated: main.js saw the page go hidden during this gap (phone call
    // backgrounded the WebView). The small threshold applies.
    if (pageHidden || lastVisibilityHiddenAt >= lastHeartbeatAt) {
        return true;
    }
    // Uncorroborated: a CPU-starved-but-alive loop shows 2-4 s drift under heavy
    // decode; only a much larger gap is a credible freeze.
    return drift > SUSPEND_THRESHOLD;
}

/**
 * Recover from a Worker suspension WITHOUT the false reconnect. If the socket is
 * still OPEN, re-baseline the watchdogs and re-prime the stream (the phone's
 * dead-man timer turned video off while we slept) so video resumes on the SAME
 * socket. Only if the socket actually died do we fall back to a real reconnect.
 */
function resumeAfterSuspend(source) {
    const now = Date.now();
    const drift = now - lastHeartbeatAt;
    pauseFreezeTracking(now);
    lastHeartbeatAt = now;
    if (socket && socket.readyState === WebSocket.OPEN) {
        // Strike gate: if the PREVIOUS re-prime produced no fresh PONG, this
        // "suspension" is really a dead/jammed channel. After
        // SUSPEND_RESUME_MAX_STRIKES stale re-primes, reconnect in place — the
        // socket drop also flushes the stale video sitting in the TCP buffers,
        // so the accumulated display latency resets without a page reload.
        if (lastResumeAt !== 0 && lastPongAt <= lastResumeAt) {
            resumeStrikes++;
        } else {
            resumeStrikes = 0;
        }
        if (resumeStrikes >= SUSPEND_RESUME_MAX_STRIKES) {
            debugLog('resume strikes exhausted (' + resumeStrikes + ' re-primes, no fresh PONG) — reconnecting');
            resumeStrikes = 0;
            lastResumeAt = 0;
            forceReconnect('suspendStrikes drift=' + drift + 'ms');
            return;
        }
        lastResumeAt = now;
        debugLog('resumed after ' + drift + 'ms (' + source + ', backgrounded during a call?) — socket OPEN, re-prime not reconnect');
        // Fresh baselines so the dead-channel checks don't fire on the sleep gap.
        lastPongAt = now;
        lastheart = now;
        // #377: the sleep is not link silence. A stall in progress restarts its count from
        // the resume, so it still gets its full 8 s before the close.
        lastDataAt = now;
        if (stallStartedAt !== 0) {
            stallStartedAt = now;
        }
        // F1: same grace for the video-starve watchdog — the frame gap was sleep
        // time, not a dead video socket (distorts one frameAge metric sample).
        if (lastFrameAt !== 0) { lastFrameAt = now; }
        videoStarveStrikes = 0;
        videoProbeSentAt = 0;
        videoIdleVerifiedAt = 0;
        armDataWatchdog();
        reprimeAfterGap(now);
    } else {
        debugLog('resumed after ' + drift + 'ms (' + source + ') — socket rs=' + (socket ? socket.readyState : -1) + ', reconnecting');
        forceReconnect('resumeAfterSuspend drift=' + drift + 'ms rs=' + (socket ? socket.readyState : -1));
    }
}

/** (Re)starts the two-stage no-data watchdog: soft stall first, close later. */
function armDataWatchdog() {
    if (pongtimer !== null) clearTimeout(pongtimer);
    pongtimer = setTimeout(onSoftStall, SOFT_STALL_TIMEOUT);
}

/**
 * After a gap with no exchange (Worker suspension, link stall) on a socket that stayed open:
 *   - skip-to-latest: the phone never flow-controls, so the frames it wrote during the gap
 *     are about to pour in back to back. Drop them instead of replaying them (see the SKIP_*
 *     constants), and close the stale decoded frames so the render loop cannot show them;
 *   - re-prime: the phone's 3 s browser-liveness dead-man turned video focus off during the
 *     gap (no PING reached it), and only a START turns it back on. START re-enables video,
 *     REQUEST_KEYFRAME pulls a fresh IDR, a PING re-baselines the watchdogs.
 */
function reprimeAfterGap(now) {
    skippingStale = true;
    skipStaleStartAt = now;
    skipStaleDropped = 0;
    lastSkipArrivalAt = now;
    for (const frame of pendingFrames) {
        if (frame && frame.close) { try { frame.close(); m.vfLive--; } catch (e) { /* already closed */ } }
    }
    pendingFrames = [];
    underflow = true;
    // The display latency we are about to discard must not be carried in the
    // backlog gauge (totalRxFrames - totalRendered) as leftover lag.
    m.totalRendered = m.totalRxFrames;
    try {
        socket.sendObject({action: "START"});
        // PING on the control socket (when present) for a fast PONG that re-
        // baselines the watchdog; falls back to the video socket otherwise.
        m.pingsSent++;
        controlSendObject({action: "PING"});
        socket.sendObject({action: "REQUEST_KEYFRAME"});
    } catch (e) { /* next heartbeat tick retries */ }
}

/** Any binary message from the phone, on any socket: the link is alive. */
function noteDataReceived() {
    // The close is already under way (8 s budget spent): a straggler byte is not a recovery,
    // socketClose ends the stall as 'closed'.
    if (forceReconnectPending || isReconnecting) {
        return;
    }
    lastDataAt = Date.now();
    if (stallStartedAt !== 0) {
        // A suspension inside the stall already re-primed at the resume (and restarted the
        // stall from there): a second START and keyframe request would restart the skip window.
        const reprimedAtResume = lastResumeAt !== 0 && lastResumeAt >= stallStartedAt;
        endSoftStall('recovered');
        if (!reprimedAtResume) reprimeAfterGap(lastDataAt);
        // The frame gap was the stall: the video-starve watchdog starts over, as after a
        // suspension. Otherwise a control PONG landing before the first frame reads as
        // "control alive, video dead" and closes a link that just came back.
        videoStarveStrikes = 0;
        videoProbeSentAt = 0;
        videoIdleVerifiedAt = 0;
        // B1: the re-prime PING rode the control socket; the end-of-backlog mark needs one
        // on the video socket (legacy already sent it there).
        if (controlChannelOpen()) {
            try { m.pingsSent++; socket.sendObject({action: 'PING'}); } catch (e) { /* videoResumeTimer reconnects */ }
        }
    }
    armDataWatchdog();
}

/**
 * Stage 1 of the no-data watchdog. Nothing arrived for SOFT_STALL_TIMEOUT: tell
 * the page (discreet badge, the last picture stays), probe the phone with a PING
 * on every open socket, and leave the socket alone until NO_DATA_TIMEOUT.
 */
function onSoftStall() {
    pongtimer = null;
    if (isServerShuttingDown) {
        return;
    }
    // A frozen Worker (call in the foreground) is not a stalled link.
    if (workerWasSuspended()) {
        resumeAfterSuspend('softStall');
        return;
    }
    const now = Date.now();
    if (stallStartedAt === 0) {
        // A new stall before the picture of the previous one came back: this one owns the badge.
        cancelVideoResumeWait();
        stallStartedAt = lastDataAt !== 0 ? lastDataAt : (now - SOFT_STALL_TIMEOUT);
        debugLog('soft stall: no data for ' + (now - stallStartedAt) + 'ms, socket kept open, probing'
            + ' sinceLastPong=' + (lastPongAt ? (now - lastPongAt) : -1) + 'ms');
        self.postMessage({ stall: { active: true, since: stallStartedAt } });
        try {
            m.pingsSent++;
            controlSendObject({action: 'PING'});
            if (controlChannelOpen() && socket && socket.readyState === WebSocket.OPEN) {
                // B1: probe the video socket too, the phone answers on the socket
                // the PING came from.
                m.pingsSent++;
                socket.sendObject({action: 'PING'});
            }
        } catch (e) { /* the hard stage below still runs */ }
    }
    pongtimer = setTimeout(noPong, Math.max(0, NO_DATA_TIMEOUT - (now - stallStartedAt)));
}

/** #557: a frame reached the canvas. Ends a freeze in progress and restarts the count. */
function notePaint() {
    const now = Date.now();
    if (freeze !== null) {
        endFreeze(now, 'recovery');
    }
    lastPaintAt = now;
    unpaintedSince = 0;
    atLastPaint.rx = m.totalRxFrames;
    atLastPaint.dec = m.cumDec;
    atLastPaint.unpainted = m.cumUnpainted;
}

/** The freeze in progress as main.js relays it: counters are since the last paint. */
function freezeSnapshot(now) {
    return {
        since: freeze.since,
        durationMs: now - freeze.since,
        cause: freeze.cause,
        decoder: decoder !== null ? 'webcodecs' : (broadwayDecoder !== null ? 'broadway' : 'none'),
        b1: !!controlChannelPort,
        rx: m.totalRxFrames - atLastPaint.rx,
        dec: m.cumDec - atLastPaint.dec,
        unpainted: m.cumUnpainted - atLastPaint.unpainted,
    };
}

/**
 * Heartbeat (1 Hz): starts a freeze once the picture has been stuck for FREEZE_MS, and
 * sends main.js a fresh copy of the one in progress each tick, so a reload keeps the
 * latest numbers.
 */
function checkFreeze(now) {
    if (lastPaintAt === 0 || pageHidden) {
        return;
    }
    if (freeze === null) {
        let since = 0;
        let cause = '';
        if (unpaintedSince !== 0) {
            since = unpaintedSince;
            cause = 'no_paint';
        } else if (stallStartedAt !== 0 || isReconnecting) {
            since = Math.max(lastPaintAt, stallStartedAt || silentSince || lastDataAt);
            cause = 'no_data';
        }
        if (since === 0 || now - since < FREEZE_MS) {
            return;
        }
        freeze = { since: since, cause: cause };
        debugLog('picture freeze (' + cause + ') since ' + (now - since) + 'ms');
    }
    self.postMessage({ freeze: Object.assign({ active: true }, freezeSnapshot(now)) });
}

/** Reports the end of the freeze in progress: recovery (a paint) or suspend (page hidden). */
function endFreeze(now, endedBy) {
    const report = Object.assign({ active: false, endedBy: endedBy }, freezeSnapshot(now));
    freeze = null;
    debugLog('picture freeze ended (' + endedBy + ') after ' + report.durationMs + 'ms');
    self.postMessage({ freeze: report });
}

/** The driver cannot see the page (call, other app): what follows is not a freeze. */
function pauseFreezeTracking(now) {
    if (freeze !== null) {
        endFreeze(now, 'suspend');
    }
    unpaintedSince = 0;
}

/** Ends the current soft stall and reports it (badge cleared by the page). */
function endSoftStall(outcome) {
    const since = stallStartedAt;
    stallStartedAt = 0;
    const durationMs = Date.now() - since;
    debugLog('soft stall ended (' + outcome + ') after ' + durationMs + 'ms');
    const stall = { active: false, since: since, durationMs: durationMs, outcome: outcome };
    cancelVideoResumeWait();
    if (outcome === 'recovered') {
        // Told to the page by confirmVideoResumed, on the IDR that restarts the picture: any byte (a PONG)
        // ends the stall for the watchdogs, only a picture ends it for the driver.
        pendingRecovered = stall;
        backlogDrained = false;
        videoResumeTimer = setTimeout(onVideoNotResumed, VIDEO_RESUME_TIMEOUT);
    } else {
        self.postMessage({ stall: stall });
    }
    queueClientEvent({ kind: 'soft_stall', duration_ms: durationMs, outcome: outcome, b1: !!controlChannelPort });
}

function cancelVideoResumeWait() {
    pendingRecovered = null;
    if (videoResumeTimer !== null) {
        clearTimeout(videoResumeTimer);
        videoResumeTimer = null;
    }
}

/** A live frame got through after a recovered stall: the page may drop its badge. */
function confirmVideoResumed() {
    const stall = pendingRecovered;
    cancelVideoResumeWait();
    self.postMessage({ stall: stall });
}

/**
 * The link answered after a stall but no live frame followed (the phone did not turn the
 * video back on, or the picture is wedged): reconnect, the page still shows its badge and
 * its waiting-screen timer still runs from the first silence.
 */
function onVideoNotResumed() {
    videoResumeTimer = null;
    if (pendingRecovered === null || isServerShuttingDown) {
        return;
    }
    if (workerWasSuspended()) {
        // The wait was sleep time, not a missing picture.
        videoResumeTimer = setTimeout(onVideoNotResumed, VIDEO_RESUME_TIMEOUT);
        return;
    }
    pendingRecovered = null;
    forceReconnect('videoNotResumed(' + VIDEO_RESUME_TIMEOUT + 'ms) sinceLastFrame='
        + (lastFrameAt ? (Date.now() - lastFrameAt) : -1) + 'ms rs=' + (socket ? socket.readyState : -1));
}

/** Queues one telemetry record for the phone and sends it if the socket is open. */
function queueClientEvent(ev) {
    if (!clientEventsEnabled) {
        clientEventQueue = [];
        return;
    }
    clientEventQueue.push(ev);
    if (clientEventQueue.length > CLIENT_EVENT_QUEUE_MAX) {
        clientEventQueue.shift();
    }
    flushClientEvents();
}

/** Sends the queued telemetry on the video socket (the only one that takes actions). */
function flushClientEvents() {
    if (!clientEventsEnabled || !socket || socket.readyState !== WebSocket.OPEN) {
        return;
    }
    while (clientEventQueue.length > 0) {
        const ev = clientEventQueue.shift();
        try {
            socket.send(JSON.stringify(Object.assign({action: 'CLIENT_EVENT'}, ev)));
        } catch (e) {
            clientEventQueue.unshift(ev);
            return;
        }
    }
}

/**
 * Stage 2 of the no-data watchdog: still no byte NO_DATA_TIMEOUT after the last
 * one. The reason travels in the 4001 close frame to the phone's stream_stopped
 * event: keep the "noData(" prefix, PostHog queries group on it.
 */
function noPong() {
    pongtimer = null;
    // 🚨 NOUVEAU: Ne pas envoyer d'erreur si le serveur est en shutdown
    if (isServerShuttingDown) {
        console.log('Server is shutting down, ignoring no pong');
        return;
    }
    // The data gap may just be a suspended Worker (call in the foreground), not a
    // dead channel — re-prime the live socket instead of reconnecting.
    if (workerWasSuspended()) {
        resumeAfterSuspend('noPong');
        return;
    }
    // Transient drop: reconnect the WebSocket in place. Never reload the page —
    // it is hosted remotely and a reload hangs in a no-coverage zone.
    const now = Date.now();
    const sinceLastPong = lastPongAt ? (now - lastPongAt) : -1;
    const sinceLastFrame = lastFrameAt ? (now - lastFrameAt) : -1;
    console.warn('No data from phone (pong watchdog) — forcing in-place reconnect');
    forceReconnect('noData(' + NO_DATA_TIMEOUT + 'ms) sinceLastPong=' + sinceLastPong + 'ms sinceLastFrame='
        + sinceLastFrame + 'ms pongDef=' + (m.pingsSent - m.pongsRx) + ' rs=' + (socket ? socket.readyState : -1));
}

function heartbeat() {
    // 🚨 NOUVEAU: Ne pas envoyer de ping si le serveur est en shutdown
    if (isServerShuttingDown) {
        return;
    }

    // Worker-suspension guard: if this tick fires long after the previous one, the
    // Worker was frozen (WebView backgrounded during a phone call). The PONG gap
    // below would be sleep time, not a dead channel — re-prime the live socket
    // instead of force-reconnecting it. This is the #1 field cause of the loop.
    if (workerWasSuspended()) {
        resumeAfterSuspend('heartbeat');
        return;
    }
    // Event-loop health: how late is this 1 s tick beyond its schedule.
    if (lastHeartbeatAt !== 0) {
        const tickDrift = (Date.now() - lastHeartbeatAt) - 1000;
        if (tickDrift > m.tickDriftMax) {
            m.tickDriftMax = tickDrift;
        }
    }
    lastHeartbeatAt = Date.now();
    checkFreeze(lastHeartbeatAt);

    // Silent WebGL context loss: some browsers drop the context without firing the
    // webglcontextlost event. Catch it here so the flag (and the log) reflect a
    // frozen picture even when the event never came. Restore still depends on the
    // browser firing webglcontextrestored; this only ensures detection + honest
    // metrics (ren=0) instead of a silent freeze that reads healthy.
    if (!glContextLost && gl && gl.isContextLost && gl.isContextLost()) {
        glContextLost = true;
        glContextLostAt = Date.now();
        texturePool.length = 0;
        debugLog('WebGL context LOST (silent, no event) — render paused, awaiting restore');
    }
    // F3 escalation (audit 2026-07-07): a SILENT loss never fires
    // webglcontextlost, so per spec webglcontextrestored never comes either —
    // detection alone left a permanent freeze with healthy watchdogs. 15s with
    // no restore (either path) means this context is not coming back: ask the
    // main thread for a reload-when-online.
    if (glContextLost && glContextLostAt !== 0 && !glEscalated
        && (Date.now() - glContextLostAt) > 15000) {
        glEscalated = true;
        debugLog('WebGL context lost >15s with no restore — requesting page reload');
        try { self.postMessage({ fatalFreeze: 'gl context lost, no restore in 15s' }); } catch (e) { /* ignore */ }
    }

    // Dead control channel: the phone replies to every PING with a PONG sentinel
    // (unittype 31). lastPongAt is updated only by that sentinel, never by video
    // frames, so a half-open channel masked by trickling buffered video is still
    // caught here — independently of video flow.
    if (lastPongAt !== 0 && (Date.now() - lastPongAt) > CONTROL_ZOMBIE_TIMEOUT) {
        const gap = Date.now() - lastPongAt;
        // F4 (audit 2026-07-07): a ZOMBIE control socket (readyState OPEN but a
        // half-open TCP) swallows the PINGs, so the PONG gap says nothing about
        // the video link. While frames are demonstrably fresh, cycle the control
        // socket and route one PING via the video socket instead of dropping a
        // healthy stream. The 5s guard (< PONG_TIMEOUT) lets the cycle repeat if
        // the fresh control socket zombifies again; a video that is ALSO stale
        // exits through the reconnect below or the F1/noData watchdogs.
        if (controlChannelOpen() && lastFrameAt !== 0 && (Date.now() - lastFrameAt) < 5000
            && (Date.now() - controlCycledAt) > 5000) {
            controlCycledAt = Date.now();
            debugLog('PONG gap ' + gap + 'ms but video fresh (frameAge=' + (Date.now() - lastFrameAt) + 'ms) — cycling zombie control socket (F4)');
            lastPongAt = Date.now();
            try { startControlSocket(); } catch (e) { /* next tick falls through to reconnect */ }
            try { socket.sendObject({action: 'PING'}); } catch (e) { /* video send error → next tick */ }
        } else if (gap > PONG_TIMEOUT) {
            console.warn('No PONG from phone for ' + gap + 'ms — forcing in-place reconnect');
            forceReconnect('pongTimeout gap=' + gap + 'ms sinceLastFrame=' + (lastFrameAt ? (Date.now() - lastFrameAt) : -1)
                + 'ms pongDef=' + (m.pingsSent - m.pongsRx) + ' rs=' + (socket ? socket.readyState : -1));
            return;
        }
    }

    // #711: the frames that arrive feed every watchdog here, while the picture waits for an IDR.
    // On a new connection the phone restarts the video, and that begins with one. The reason
    // travels to stream_stopped: keep the "noKeyframe(" prefix, PostHog queries group on it.
    if (keyframeWaitSince !== 0 && (lastHeartbeatAt - keyframeWaitSince) > keyframeWaitMs) {
        keyframeWaitMs = Math.min(keyframeWaitMs * 2, KEYFRAME_WAIT_MAX_MS);
        forceReconnect('noKeyframe(' + (lastHeartbeatAt - keyframeWaitSince) + 'ms) decoder='
            + (decoder !== null ? 'webcodecs' : 'broadway ' + m.bwReason));
        return;
    }

    // Video-starve watchdog (F1, audit 2026-07-07; static-screen fix 2026-09-05):
    // under B1 the PONG rides its own socket, so a dead/half-open VIDEO socket
    // keeps NO_DATA and PONG_TIMEOUT fed while the picture freezes forever
    // (bench/browser/repro-video-starve.js). Watch the video flow itself. Armed
    // only when (a) B1 carries the PONGs and (b) frames have flowed on THIS
    // connection, so a phone that legitimately projects nothing never trips it.
    //
    // A silent video socket is NOT proof of death: Android Auto sends no frame
    // at all while its screen does not repaint (ABRP full screen, the preflight
    // "check your phone" page; the rail clock forces about one frame a minute),
    // and the 07/07 version reconnected such a healthy session every ~7 s (57
    // times in 15 min on the OPPO CPH2305, overlay every time; see
    // bench/browser/repro-static-screen.js). The discriminator is a PING on the
    // VIDEO socket itself: the phone answers on the socket the PING came from
    // (ControlSocketServer.handlePingAction replies to the sender), which a
    // half-open TCP or a wedged sender cannot do.
    //
    // Strike 1: probe the video socket, and, once per CONNECTION, re-prime it
    // (START turns the video back on, with a fresh IDR, when it was merely turned
    // off; when it was on, the phone only repeats the codec config, which
    // headerMagic ignores, #711). Once per connection, not per idle episode:
    // the phone tracks STREAM_REQUESTED and KEYFRAME_REQUESTED on each of them,
    // and a screen like ABRP repaints every ~30 s, so a per-episode re-prime
    // cost four analytics events a minute for the whole drive. A PONG back on
    // the video socket ⇒ alive but idle: stay quiet, re-probe every
    // VIDEO_STARVE_TIMEOUT. No PONG within ~2 s (strike 3) ⇒ dead ⇒ reconnect.
    //
    // Strike 3 reconnects only when the CONTROL socket answered after the probe was
    // sent (#377): this watchdog is for a video socket that died ALONE. When the
    // control socket went silent too, the whole link is stalled (a Wi-Fi drop, also on
    // a static screen), and the two-stage no-data watchdog owns it (badge at 3 s,
    // close at 8 s); reconnecting here would close a link that may come back.
    if (controlChannelOpen() && framesThisConn > 0 && lastFrameAt !== 0
        && socket && socket.readyState === WebSocket.OPEN
        && (Date.now() - lastFrameAt) > VIDEO_STARVE_TIMEOUT) {
        const nowStarve = Date.now();
        if (videoProbeSentAt !== 0 && lastVideoPongAt !== 0) {
            // The video socket answered the probe: alive, the screen is static.
            if (!videoIdleLogged) {
                videoIdleLogged = true;
                debugLog('video idle ' + (nowStarve - lastFrameAt) + 'ms but the video socket answers PING: static screen, not reconnecting');
            }
            videoStarveStrikes = 0;
            videoProbeSentAt = 0;
            videoIdleVerifiedAt = nowStarve;
        } else if (videoIdleVerifiedAt !== 0 && (nowStarve - videoIdleVerifiedAt) < VIDEO_STARVE_TIMEOUT) {
            // Verified alive recently: wait before probing again.
        } else {
            videoStarveStrikes++;
            if (videoStarveStrikes === 1) {
                try {
                    if (!starveReprimedThisConn) {
                        starveReprimedThisConn = true;
                        debugLog('video starved ' + (nowStarve - lastFrameAt) + 'ms with fresh PONG — re-priming and probing the video socket (strike 1)');
                        socket.sendObject({action: 'START'});
                        socket.sendObject({action: 'REQUEST_KEYFRAME'});
                    }
                    lastVideoPongAt = 0;
                    videoProbeSentAt = nowStarve;
                    m.pingsSent++;
                    socket.sendObject({action: 'PING'});
                } catch (e) {
                    forceReconnect('videoStarvedSendError ' + (e && e.message ? e.message : e));
                    return;
                }
            } else if (videoStarveStrikes >= 3 && lastControlPongAt > videoProbeSentAt) {
                forceReconnect('videoStarved ' + (nowStarve - lastFrameAt) + 'ms (control PONG alive, video socket silent to PING)');
                return;
            }
        }
    }

    if (lastheart !== 0) {
        if ((Date.now() - lastheart) > 3000) {
            if (socket.readyState === WebSocket.OPEN) {
                try {
                    socket.sendObject({action: "START"});
                } catch (e) {
                    self.postMessage({error: e});
                    forceReconnect('startSendError ' + (e && e.message ? e.message : e));
                }
            }
        }
    }

    lastheart = Date.now();
    let pingPayload = {action: "PING"};
    if (typeof frameRate !== 'undefined') {
        pingPayload.fps = frameRate;
    }
    m.pingsSent++;
    // B1: PING rides the control socket when present so the PONG can come back
    // without queueing behind video. Falls back to the video socket otherwise.
    controlSendObject(pingPayload);
}



function handleMessage(event) {
    // 🚨 NOUVEAU: Vérifier si c'est un message texte (JSON) ou binaire
    if (typeof event.data === 'string') {
        try {
            const message = JSON.parse(event.data);

            // #426: the phone's support ID, for the waiting screen (sent on each open).
            if (message.type === 'session_info') {
                self.postMessage({ sessionInfo: { supportId: typeof message.supportId === 'string' ? message.supportId : '' } });
                return;
            }

            // #667: where Android Auto's head unit server stands on the phone.
            if (message.type === 'server_state') {
                self.postMessage({ serverState: typeof message.state === 'string' ? message.state : null });
                return;
            }

            // Détecter le shutdown du serveur
            if (message.type === 'server_shutdown') {
                console.warn('Server is shutting down:', message.reason);
                debugLog('server shutdown: ' + message.reason);

                // 🚨 Marquer le flag pour éviter les erreurs en cascade
                isServerShuttingDown = true;
                // No stall carries over a phone restart (#354 reconnects locally after it).
                stallStartedAt = 0;
                cancelVideoResumeWait();

                // Notifier le thread principal
                self.postMessage({
                    serverShutdown: true,
                    reason: message.reason,
                    timestamp: message.timestamp
                });

                // Arrêter le heartbeat
                if (heart) {
                    clearInterval(heart);
                    heart = 0;
                }

                // Arrêter le timer pongtimer
                if (pongtimer) {
                    clearTimeout(pongtimer);
                    pongtimer = null;
                }

                // B1: tear down the control socket too (no-op on legacy path).
                closeControlSocket();

                return;
            }
        } catch (e) {
            console.error('Error parsing message:', e);
        }
    } else {
        // Message binaire (vidéo)
        const dat = new Uint8Array(event.data)
        handleVideoMessage(dat)
    }
}

function handleVideoMessage(dat){

    // 🚨 AMÉLIORATION: Réinitialiser le watchdog sur TOUT paquet vidéo reçu
    // Cela prouve que la connexion est active même si le PING/PONG spécifique saute
    noteDataReceived();

    m.rxBytes += dat.length;

    let unittype = (dat[4] & 0x1f);
    if (unittype === 31)
    {
        // Server PONG sentinel — proof the control channel is alive. Tracked
        // separately from video so heartbeat() can detect a half-open channel.
        // On the VIDEO socket it is also the answer to the starve probe: the
        // phone replies to the sender (ControlSocketServer.handlePingAction), so
        // a sentinel here proves this socket is alive in both directions.
        m.pongsRx++;
        lastPongAt = Date.now();
        lastVideoPongAt = lastPongAt;
        if (pendingRecovered !== null) {
            backlogDrained = true;
        }
        return;
    }
    if (unittype === 1 || unittype === 5) {
        // lastFrameAt/framesThisConn now update inside videoMagic: anchoring them
        // on THIS message-level first-NAL sniff missed every SPS-led AU framing
        // (Redmi/PixelOS MediaCodec), starving the F1 watchdog on those devices
        // while video flowed (found by the repro's embedded synthetic source).
        videoMagic(dat);
        // Stage 2→3 promotion now fires from videoMagic on a decoded IDR, so it
        // also covers the else-branch below (a keyframe whose message is led by
        // SPS/PPS/AUD reaches the IDR via separateNalUnits→headerMagic→videoMagic).
    }
    else
        separateNalUnits(dat).forEach(headerMagic)
}

/**
 * Re-queries the phone's local HTTP discovery endpoint after a drop. The phone
 * re-randomises the WebSocket port on every service start, and a settings
 * change can alter the resolution while the page stays open, so both the port
 * and the dimensions captured at INIT go stale. Uses reconnect=true so the
 * query stays side-effect-free on the phone (no UpdateUiConfigRequest pushed to
 * Android Auto). Returns the parsed discovery JSON, or null when every probe
 * fails — the caller then keeps the last known port and dimensions.
 */
async function rediscoverPort() {
    for (let i = 0; i < DISCOVERY_PORT_COUNT; i++) {
        const discoveryPort = DISCOVERY_PORT_BASE + i;
        try {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 3000);
            const url = `https://taada.top:${discoveryPort}/getsocketport?w=${width}&h=${height}&webcodec=${typeof VideoDecoder !== 'undefined'}&reconnect=true`;
            const response = await fetch(url, {method: 'get', signal: controller.signal});
            clearTimeout(timeout);
            if (!response.ok) {
                continue;
            }
            const json = JSON.parse(await response.text());
            if (json && json.port) {
                console.log(`Rediscovered WebSocket port ${json.port} via discovery port ${discoveryPort}`);
                return json;
            }
        } catch (e) {
            console.log(`Discovery port ${discoveryPort} failed: ${e.message}`);
            // A probe that timed out is a link that does not answer, not a closed port (a
            // closed port is refused at once): the other four would time out too, 15 s in
            // all during which a link that just came back is not picked up.
            if (e && e.name === 'AbortError') {
                break;
            }
        }
    }
    console.warn('Port rediscovery failed on all ports, keeping last known port ' + port);
    return null;
}

/**
 * Applies the geometry learned from a reconnect-time discovery probe. The phone
 * can change resolution while the page stays connected — a settings change
 * restarts its service, which is exactly what triggers the reconnect — so the
 * width/height/margins captured at INIT go stale. Re-deriving them here keeps
 * the WebGL texture, the offscreen canvas and the decoder in sync with the
 * phone; a stale width/height shears every decoded frame. The main thread is
 * notified so it can re-apply the CSS letterbox sizing and touch-coordinate
 * mapping it owns.
 */
function applyRediscoveredConfig(json) {
    if (!json) {
        return;
    }

    // Mirror main.js postWorkerMessages(): the resolution index maps to fixed
    // decoder dimensions. Keep the two in lockstep.
    let newWidth, newHeight;
    if (json.resolution === 2) {
        newWidth = 1920;
        newHeight = 1080;
    } else if (json.resolution === 1) {
        newWidth = 1280;
        newHeight = 720;
    } else {
        newWidth = 800;
        newHeight = 480;
    }

    const dimensionsChanged = newWidth !== width || newHeight !== height;
    width = newWidth;
    height = newHeight;

    if (dimensionsChanged && gl) {
        // Only the worker can resize the canvas after transferControlToOffscreen.
        // Assigning width/height reallocates (and clears) the drawing buffer, so
        // do it only on a real change to avoid a black flash on a plain reconnect.
        gl.canvas.width = width;
        gl.canvas.height = height;
        gl.viewport(0, 0, width, height);
        console.log(`Reconnect: resized decoder/canvas to ${width}x${height}`);
    }

    // The main thread owns the CSS letterbox sizing and touch-coordinate
    // mapping; hand it the fresh geometry so both survive the reconnect.
    self.postMessage({
        resolutionUpdate: {
            width: width,
            height: height,
            widthMargin: json.widthMargin || 0,
            heightMargin: json.heightMargin || 0
        }
    });
}

/**
 * Resets per-session client state so a reconnect starts clean. Without this,
 * stale module-level state leaks across a reconnect: the waiting/ready UI never
 * reappears (firstVideoFrameReceived), the heartbeat staleness check mis-fires
 * (lastheart), a dangling timer fires against the new socket (pongtimer), and
 * pre-drop frames render after reconnect — leaking WebCodecs VideoFrames that
 * are never closed.
 */
function resetStreamStateForReconnect() {
    firstVideoFrameReceived = false;
    lastheart = 0;
    lastPongAt = 0;
    lastVideoPongAt = 0;
    videoProbeSentAt = 0;
    videoIdleVerifiedAt = 0;
    videoIdleLogged = false;
    resumeStrikes = 0;
    lastResumeAt = 0;
    lastDataAt = 0;
    // A real reconnect already discards the backlog via the socket drop; clear any
    // in-progress skip-to-latest drain so it can't carry into the fresh stream.
    skippingStale = false;
    skipStaleDropped = 0;

    // Re-baseline the pipeline metrics: the reconnect just discarded everything
    // in flight (TCP buffers, decoder queue, pendingFrames), so carrying the old
    // backlog / PONG deficit across would misread as leftover lag.
    m.totalRendered = m.totalRxFrames;
    m.pingsSent = 0;
    m.pongsRx = 0;
    m.lastArrivalAt = 0;   // don't count the reconnect gap as a source stall

    if (pongtimer) {
        clearTimeout(pongtimer);
        pongtimer = null;
    }

    for (const frame of pendingFrames) {
        if (frame && frame.close) {
            try { frame.close(); m.vfLive--; } catch (e) { /* frame already closed */ }
        }
    }
    pendingFrames = [];
    underflow = true;

    // Recreate the video decoder: one left wedged on a partial GOP from before
    // the drop stays wedged after it. The server re-sends the codec config and
    // forces a fresh IDR on reconnect, so a fresh decoder re-initialises cleanly.
    // The Broadway fallback has no VideoDecoder to recreate — it re-syncs on the
    // next SPS+IDR once pendingFrames and sps are cleared.
    sps = undefined;
    awaitingKeyframe = true;
    keyframeWaitSince = 0;
    if (broadwayDecoder === null) {
        if (decoder && decoder.state !== 'closed') {
            try { decoder.close(); } catch (e) { /* already closed */ }
        }
        try {
            createVideoDecoder();
        } catch (e) {
            switchToBroadway('reconnect-ctor-threw: ' + (e && e.message ? e.message : e));
        }
    }
}

/**
 * Short code of a close reason for the page's waiting screen and the client_overlay_shown
 * event. Kept next to the reasons it reads: renaming a reason here is seen here.
 */
function reasonFamily(reason) {
    const r = String(reason || '');
    if (r.indexOf('noData') === 0) return 'ND';
    if (r.indexOf('pongTimeout') === 0) return 'PT';
    if (r.indexOf('videoStarved') === 0 || r.indexOf('videoNotResumed') === 0) return 'VS';
    if (r.indexOf('noKeyframe') === 0) return 'KF';
    if (r.indexOf('suspendStrikes') === 0 || r.indexOf('resumeAfterSuspend') === 0) return 'SU';
    if (r.indexOf('connectTimeout') === 0) return 'CT';
    return 'CL';
}

/**
 * Triggers an in-place reconnect of the control WebSocket without reloading the
 * page. Closing the socket fires its 'close' event — the single canonical entry
 * into socketClose(), de-duped by the isReconnecting guard.
 */
function forceReconnect(reason) {
    if (isServerShuttingDown || forceReconnectPending || isReconnecting) {
        return;
    }
    forceReconnectPending = true;
    // Propagate the trigger reason into the WebSocket close frame so it reaches
    // the phone's RETRIEVABLE log (ControlSocketServer.onClose logs reason +
    // closedBy=REMOTE_PEER). The Tesla browser console is not collectable in the
    // field, so this close-frame relay is how we learn WHY the client bailed.
    // App-specific close code 4001 = "client liveness watchdog".
    const closeReason = String(reason || 'forced reconnect').slice(0, 120);
    if (socket && (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN)) {
        console.log('Forcing in-place reconnect: closing socket (' + closeReason + ')');
        try { socket.close(4001, closeReason); } catch (e) { try { socket.close(); } catch (e2) { /* ignore */ } }
        // On a dead link the close handshake cannot complete: the browser fires 'close'
        // only once the phone's answer gets through, i.e. when the link is back (measured
        // on the real phone, 01/12). Do not wait for it to start the reconnect cycle; the
        // late 'close' of this socket is then ignored as stale (socketClose guards).
        const closing = socket;
        setTimeout(() => {
            if (socket === closing && forceReconnectPending && !isReconnecting) {
                debugLog('close handshake still pending after ' + CLOSE_HANDSHAKE_WAIT_MS + 'ms: reconnecting without it');
                socketClose({ code: 4001, reason: closeReason });
            }
        }, CLOSE_HANDSHAKE_WAIT_MS);
    } else {
        console.log('Forcing in-place reconnect: socket already closed (' + closeReason + ')');
        socketClose({reason: closeReason});
    }
}

// ========== B1 Control Channel (separate WebSocket for PING/PONG + touch) ======
// When the phone advertises controlChannelPort, low-latency control traffic moves
// off the video socket so it can never be stuck behind a queued H.264 frame
// (head-of-line blocking). EVERYTHING here is a no-op when controlChannelPort is
// falsy: no second socket is opened and every send falls back to the video socket,
// preserving the legacy single-socket behaviour byte-for-byte.

// HOTFIX 2026-07-12: builds 66-70 carry the B1 server without the dead-man re-arm
// (Fix A, vc71+), so B1 is gated on the advertised buildversion. Applied on the
// in-worker rediscovery path; the INIT path is gated by main.js. ?b1=1 forces on,
// ?b1=0 forces off. Keep in sync with main.js.
const B1_MIN_BUILDVERSION = 71;

/** True only when the dedicated control socket exists AND is OPEN. */
function controlChannelOpen() {
    return controlSocket !== null && controlSocket.readyState === WebSocket.OPEN;
}

/**
 * Routes a control message: onto the control socket when it is open, otherwise
 * onto the video socket exactly as before. Used for the PING heartbeat and the
 * binary touch path. Old phone (no controlChannelPort) ⇒ controlChannelOpen() is
 * always false ⇒ identical to calling socket.* directly.
 */
function controlSendObject(obj) {
    if (controlChannelOpen()) {
        try {
            controlSocket.send(JSON.stringify(obj));
        } catch (e) {
            // Control socket hiccupped — fall back to the video socket so the PING
            // still goes out; the control socket's own 'close' will reopen it.
            try { socket.sendObject(obj); } catch (e2) { self.postMessage({error: e2}); }
        }
    } else {
        socket.sendObject(obj);
    }
}

/** Sends raw binary (touch) on the control socket if open, else the video socket. */
function controlSendBinary(binaryData) {
    if (controlChannelOpen()) {
        controlSocket.send(binaryData);
    } else {
        socket.send(binaryData);
    }
}

/**
 * Handles a message arriving on the CONTROL socket. The only payload the phone
 * sends here is the PONG sentinel (unittype 31). It (1) updates lastPongAt (the
 * PONG_TIMEOUT input the heartbeat reads) AND (2) re-arms the NO_DATA watchdog
 * (pongtimer). NO_DATA means "no binary AT ALL, video OR PONG" (see NO_DATA_TIMEOUT),
 * and the PONG is data-from-phone proof the link is alive — so it must re-arm the
 * watchdog exactly as a video frame does in handleVideoMessage. This mirrors the
 * ORIGINAL single-socket behaviour (where the PONG arrived on the same socket as
 * video and re-armed pongtimer) and the validated lab model. It is precisely what
 * lets B1 RIDE OUT a video head-of-line stall: while video is queued, the PONG keeps
 * arriving here, re-arms NO_DATA, and we do NOT reconnect. A truly dead link stops
 * the PONG too, so NO_DATA still fires then — no regression.
 */
function handleControlMessage(event) {
    if (typeof event.data === 'string') {
        // The control channel only carries the PONG sentinel today; ignore any
        // unexpected text frame without disturbing stream state.
        return;
    }
    const dat = new Uint8Array(event.data);
    if ((dat[4] & 0x1f) === 31) {
        // Count the PONG here too: under B1 the sentinel returns on the control
        // socket, not the video socket, so without this m.pongsRx never advances
        // and the pongDef metric climbs ~1/s forever (a false "backlog").
        m.pongsRx++;
        lastPongAt = Date.now();
        lastControlPongAt = lastPongAt;
        // Re-arm NO_DATA: the PONG is proof-of-liveness, just like a video frame.
        // Without this a video-only stall fires noPong() and reconnects even though
        // the link is alive on the control channel — which would defeat B1.
        noteDataReceived();
    }
}

/**
 * Opens (or reopens) the dedicated control socket on controlChannelPort, using the
 * same wss scheme/host as the video socket. No-op when controlChannelPort is falsy
 * (old phone). The video socket's reconnect/backoff logic is the source of truth;
 * this socket only mirrors PING/PONG + touch and reopens itself if it drops alone.
 */
function startControlSocket() {
    if (!controlChannelPort) {
        return; // Legacy single-socket path: nothing to do.
    }
    // Tear down any previous control socket before opening a fresh one (called on
    // every (re)connect with a possibly-changed port).
    closeControlSocket();

    controlSocket = new WebSocket(`wss://taada.top:${controlChannelPort}`);
    controlSocket.binaryType = "arraybuffer";

    controlSocket.addEventListener('open', () => {
        controlSocket.binaryType = "arraybuffer";
        debugLog('control WS open (port ' + controlChannelPort + ')');
    });

    controlSocket.addEventListener('message', event => handleControlMessage(event));

    // If the control socket dies on its own (without the video socket dropping),
    // reopen it after a short delay. Until it is back, controlSendObject/Binary
    // transparently fall back to the video socket, so PING/touch keep flowing and
    // the video-socket watchdog/reconnect is never affected.
    const reopenIfStale = (ev) => {
        if (ev && ev.target !== controlSocket) {
            return; // stale socket event after we already replaced it
        }
        if (isServerShuttingDown || isReconnecting || !controlChannelPort) {
            return; // a full reconnect (or shutdown) will rebuild it via startSocket()
        }
        if (controlReopenScheduled) {
            return; // F10: error+close both fire — one reopen timer is enough
        }
        controlReopenScheduled = true;
        debugLog('control WS closed (port ' + controlChannelPort + ') — reopening');
        setTimeout(() => {
            controlReopenScheduled = false;
            // Only reopen if a full reconnect hasn't taken over in the meantime.
            if (!isServerShuttingDown && !isReconnecting && controlChannelPort) {
                startControlSocket();
            }
        }, BASE_RECONNECTION_DELAY);
    };
    controlSocket.addEventListener('close', reopenIfStale);
    controlSocket.addEventListener('error', reopenIfStale);
}

/** Closes and clears the control socket (silent — no reconnect side effects). */
function closeControlSocket() {
    if (controlSocket) {
        const old = controlSocket;
        controlSocket = null; // null FIRST so reopenIfStale's stale-target guard fires
        try { old.close(); } catch (e) { /* ignore */ }
    }
}

function startSocket() {
    // Committing to a new socket: allow this socket's own failure to schedule a
    // fresh reconnect. socketClose() re-asserts isReconnecting on failure; the
    // 'open' handler below clears it for good on success.
    isReconnecting = false;
    forceReconnectPending = false;

    socket = new WebSocket(`wss://taada.top:${port}`);
    socket.sendObject = (obj) => {
        try {
            socket.send(JSON.stringify(obj));
        }
        catch (e)
        {
            self.postMessage({error:e});
        }
    }

    socket.binaryType = "arraybuffer";

    // Watchdog: a socket stuck in CONNECTING never fires 'open'. Close it so the
    // 'close' event drives socketClose() into another backoff attempt instead of
    // wedging isReconnecting=true forever.
    if (connectTimeout) {
        clearTimeout(connectTimeout);
    }
    connectTimeout = setTimeout(() => {
        if (socket && socket.readyState === WebSocket.CONNECTING) {
            console.warn('WebSocket connect timed out, closing to retry');
            try { socket.close(4002, 'connectTimeout10s'); } catch (e) { try { socket.close(); } catch (e2) { /* ignore */ } }
        }
    }, 10000);

    socket.addEventListener('open', () => {
        socket.binaryType = "arraybuffer";

        // 🎉 Connexion réussie! Réinitialiser les compteurs de reconnexion
        isReconnecting = false;
        reconnectionAttempt = 0;

        // Annuler tout timeout de reconnexion en attente
        if (reconnectionTimeout) {
            clearTimeout(reconnectionTimeout);
            reconnectionTimeout = null;
        }
        if (connectTimeout) {
            clearTimeout(connectTimeout);
            connectTimeout = null;
        }

        // Baseline the watchdogs until the first real PONG / heartbeat tick, so a
        // slow (backoff) reconnect is not mistaken for a Worker suspension.
        lastPongAt = Date.now();
        lastHeartbeatAt = Date.now();
        // F1: the video-starve watchdog only arms once frames flow on THIS
        // connection — a reconnect that gets no video stays disarmed (no loop
        // when the phone legitimately projects nothing).
        framesThisConn = 0;
        videoStarveStrikes = 0;
        lastVideoPongAt = 0;
        videoProbeSentAt = 0;
        videoIdleVerifiedAt = 0;
        videoIdleLogged = false;
        starveReprimedThisConn = false;

        console.log('✅ WebSocket connected successfully');
        debugLog('WS open (port ' + port + ')');
        // Telemetry held during the outage (a soft stall that ended in a close).
        flushClientEvents();

        // B1: bring up the dedicated control socket alongside the video socket on
        // (re)connect. No-op when controlChannelPort is falsy (legacy single-socket).
        startControlSocket();

        // Notify main thread: Socket connected
        self.postMessage({
            connectionProgress: {
                step: 2,
                message: '2/3 - Socket connected, waiting for stream...'
            }
        });

        socket.sendObject({action: "START"});
        socket.sendObject({action: "NIGHT", value: night});

        // Au lieu de demander un keyframe immédiatement, attendons un peu
        // pour voir si des données arrivent naturellement
        setTimeout(() => {
            // Ne demander un keyframe que si aucune frame n'a été reçue
            if (pendingFrames.length === 0 && underflow) {
                console.log("No frames received after socket open, requesting keyframe");
                socket.sendObject({action: "REQUEST_KEYFRAME"});
            }
        }, 1000);

        if (heart === 0) {
            heart = setInterval(heartbeat, 1000);
        }
        if (frameCounterTimer === 0) {
            frameCounterTimer = setInterval(updateFrameCounter, 1000);
        }
    });

    socket.addEventListener('close', event => socketClose(event));
    socket.addEventListener('error', event => socketClose(event));
    socket.addEventListener('message', event => handleMessage(event));
}

function socketClose(event) {
    const closeCode = (event && typeof event.code !== 'undefined') ? event.code : 'n/a';
    const closeReason = (event && event.reason) ? event.reason : '';
    const wasClean = (event && typeof event.wasClean !== 'undefined') ? event.wasClean : 'n/a';
    console.log('Socket closed — code=' + closeCode + ', reason="' + closeReason + '", wasClean=' + wasClean);

    // 🚨 PROTECTION #1: Ne pas reconnecter si le serveur est en shutdown
    if (isServerShuttingDown) {
        console.log('Server is shutting down, not reconnecting');
        return;
    }

    // 🚨 PROTECTION #2: Ignorer un événement provenant d'un socket périmé
    // (un ancien socket pourrait émettre un 'close' tardif après reconnexion).
    if (event && event.target && event.target !== socket) {
        console.log('Ignoring close/error from a stale socket');
        return;
    }

    // 🚨 PROTECTION #3: Éviter les cycles de reconnexion concurrents — 'error' et
    // 'close' se déclenchent souvent ensemble; ce drapeau les dédoublonne.
    if (isReconnecting) {
        console.log('Reconnection already in progress, ignoring duplicate event');
        return;
    }

    // Marquer qu'une reconnexion est en cours
    isReconnecting = true;
    forceReconnectPending = false;
    reconnectionAttempt++;

    // When the picture stopped: the start of the soft stall when one ran, else now
    // (a close the phone or the network initiated). The page escalates from it.
    // On a retry that failed, keep the silence start of the first close.
    if (reconnectionAttempt === 1) {
        silentSince = stallStartedAt !== 0 ? stallStartedAt : Date.now();
    }
    if (stallStartedAt !== 0) {
        endSoftStall('closed');
    }
    cancelVideoResumeWait();

    // Stopper les timers immédiatement: pendant le backoff, un tick de heartbeat
    // ou un pongtimer toucherait un socket mort (ou relancerait forceReconnect).
    if (heart !== 0) {
        clearInterval(heart);
        heart = 0;
    }
    if (pongtimer) {
        clearTimeout(pongtimer);
        pongtimer = null;
    }
    if (connectTimeout) {
        clearTimeout(connectTimeout);
        connectTimeout = null;
    }
    // B1: drop the control socket too; the video socket's reconnect drives the
    // rebuild. With isReconnecting now true, its reopen handler stays suppressed —
    // startControlSocket() in the next video 'open' reopens it on the fresh port.
    // No-op (controlSocket === null) on the legacy single-socket path.
    closeControlSocket();

    // Backoff exponentiel plafonné à 30 s. La reconnexion n'abandonne JAMAIS: le
    // lien Wi-Fi phone↔voiture finit toujours par revenir, et recharger la page
    // hors-ligne la bloquerait. Au-delà du seuil, on ne change que le message.
    // During the first two minutes of an outage the wait between retries stays short: a link
    // that stalled comes back by itself and the picture should follow within seconds, not
    // after a wait that doubled at each failed retry (real phone, 01/12, 40 s outage: picture
    // back 9 s after the link, against 3 s with the old page).
    const outageMs = silentSince !== 0 ? Date.now() - silentSince : 0;
    const exponentialDelay = Math.min(
        BASE_RECONNECTION_DELAY * Math.pow(2, reconnectionAttempt - 1),
        outageMs < FAST_RETRY_WINDOW_MS ? FAST_RETRY_MAX_DELAY : MAX_RECONNECTION_DELAY
    );

    console.log(`🔄 Connection lost. Reconnection attempt ${reconnectionAttempt} in ${exponentialDelay}ms`);

    // Persisted diagnostic (survives refresh, shown in the ?debug panel): WHY the
    // live socket closed plus what the client last received. A large sinceLastPong
    // with a much smaller sinceLastFrame (or vice-versa) tells us which half of the
    // stream starved; code/reason carries the watchdog tag set in forceReconnect().
    debugLog('disconnect #' + reconnectionAttempt
        + ' code=' + closeCode + ' reason="' + closeReason + '"'
        + ' sinceLastPong=' + (lastPongAt ? (Date.now() - lastPongAt) + 'ms' : 'n/a')
        + ' sinceLastFrame=' + (lastFrameAt ? (Date.now() - lastFrameAt) + 'ms' : 'n/a')
        + ' backlog=' + (m.totalRxFrames - m.totalRendered)
        + ' pongDef=' + (m.pingsSent - m.pongsRx)
        + ' dq=' + (decoder !== null ? decoder.decodeQueueSize : -1)
        + ' pf=' + pendingFrames.length
        + ' retryIn=' + exponentialDelay + 'ms');

    // 🚨 NOUVEAU: Notifier le thread principal de la perte de connexion
    self.postMessage({
        connectionLost: true,
        reason: (event && event.reason) || "Connection closed",
        reconnectionAttempt: reconnectionAttempt,
        nextRetryIn: exponentialDelay,
        silentSince: silentSince,
        family: reasonFamily(closeReason)
    });

    // Afficher un message informatif (le texte change après le seuil souple).
    self.postMessage({
        error: reconnectionAttempt >= SOFT_RECONNECTION_THRESHOLD
            ? `Still reconnecting to phone (attempt ${reconnectionAttempt})...`
            : `Lost connection to phone, trying to reconnect (attempt ${reconnectionAttempt})...`
    });

    // Attendre le backoff, re-découvrir le port, puis relancer le socket.
    reconnectionTimeout = setTimeout(async () => {
        console.log(`🚀 Attempting reconnection #${reconnectionAttempt}`);

        // Re-découvrir le téléphone: il re-randomise le port à chaque
        // redémarrage du service, et un changement de résolution (qui redémarre
        // justement le service) périme les dimensions capturées à l'INIT.
        const discovery = await rediscoverPort();

        // Le shutdown a pu arriver pendant l'await.
        if (isServerShuttingDown) {
            isReconnecting = false;
            return;
        }

        // Adopter le port et la géométrie fraîchement découverts. Si toutes les
        // sondes ont échoué (discovery === null), on conserve les dernières
        // valeurs connues et on retente quand même la connexion.
        if (discovery) {
            const portChanged = discovery.port !== port;
            port = discovery.port;
            // B1: the phone re-randomises ALL its ports on a service restart, so the
            // control port can change too. Adopt the fresh one (still null on an old
            // phone). startControlSocket() in the video 'open' handler picks it up.
            // HOTFIX 2026-07-12: same B1 buildversion gate as main.js — without it the
            // first in-worker rediscovery would silently re-adopt the control port.
            const b1Enabled = b1Param === "1"
                || (b1Param !== "0" && parseInt(discovery.buildversion) >= B1_MIN_BUILDVERSION);
            controlChannelPort = b1Enabled ? (discovery.controlChannelPort || null) : null;
            // A restarted phone may be another build: follow what it advertises now.
            clientEventsEnabled = discovery.clientEvents === true;
            applyRediscoveredConfig(discovery);
            debugLog('reconnect #' + reconnectionAttempt + ' → discovered port ' + discovery.port
                + (portChanged ? ' (CHANGED — phone service restarted)' : ' (same — in-place reconnect)'));
        } else {
            debugLog('reconnect #' + reconnectionAttempt + ' → port rediscovery FAILED, retrying on last port ' + port);
        }

        // Repartir d'un état propre avant de rouvrir le socket.
        resetStreamStateForReconnect();

        try {
            startSocket();
        } catch (error) {
            console.error('❌ Failed to start socket during reconnection:', error);
            if (heart !== 0) {
                clearInterval(heart);
                heart = 0;
            }
            isReconnecting = false;
            socketClose({reason: 'reconnect setup failed'}); // Relancer le backoff
        }
    }, exponentialDelay);
}

async function isWebCodecsWorkingWithDecode() {
    try {
        const sample = new Uint8Array([
            0,0,0,1,103,66,0,42,218,1,224,8,159,150,106,2,2,2,15,20,42,160,0,0,0,1,104,206,13,136,0,0,0,1,101,184,79,255,254,30,66,128,0,128,95,147,21,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,21,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,146,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,228,185,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,57,46,78,78,78,78,78,78,78,78,78,78,78,78,78,78,78,78,78,78,78,78,78,78,78,78,78,78,78,78,78,78,75,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,147,192
        ]);
        return await new Promise((resolve) => {
            // settled guard: the 1 s fallback timer fires unconditionally, so
            // without this it logs "probe timeout → Broadway" even when the probe
            // already succeeded (the stray log that confused the field reading).
            let settled = false;
            const finish = (ok, logMsg) => {
                if (settled) { return; }
                settled = true;
                if (logMsg) { debugLog(logMsg); }
                resolve(ok);
            };
            const decoder = new VideoDecoder({
                output: (frame) => {
                    frame.close();
                    finish(true);
                },
                error: (e) => finish(false, 'webcodecs probe error: ' + (e && e.message ? e.message : e))
            });
            decoder.configure({codec: 'avc1.42002a', codedHeight: 1080, codedWidth: 1920});
            const chunk = new EncodedVideoChunk({
                type: "key",
                timestamp: 0,
                data: sample
            });
            decoder.decode(chunk);
            // Fallback if neither output nor error fires. A capable browser can
            // still miss this 1 s window on a cold GPU decode service, which would
            // wrongly condemn the whole session to Broadway — logged ONLY when it
            // is a real timeout (the guard prevents a false log after success).
            setTimeout(() => finish(false, 'webcodecs probe timeout (1s) → Broadway'), 1000);
        });
    } catch (e) {
        return false;
    }
}


let appVersion= 22;
let initted = false;
let postInitJobs = [];
function messageHandler(message) {
    if (message.data.action === 'NIGHT') {
        night = message.data.value;
    }

    if (socket.readyState === WebSocket.OPEN) {
        const action = message.data.action;

        // Encoder les événements MULTITOUCH en binaire
        if (action === 'MULTITOUCH_DOWN' || action === 'MULTITOUCH_MOVE' || action === 'MULTITOUCH_UP' || action === 'MULTITOUCH_CANCEL') {
            const ending = action === 'MULTITOUCH_UP' || action === 'MULTITOUCH_CANCEL';
            // #377: no tap on a frozen picture. During a stall the socket stays open and TCP
            // would deliver the touch late, onto whatever Android Auto shows by then.
            const fingersLeft = (message.data.allTouches || []).length;
            const frozen = stallStartedAt !== 0 || pendingRecovered !== null
                || (lastDataAt !== 0 && Date.now() - lastDataAt > TOUCH_FREEZE_MS);
            if (touchGestureDropped) {
                if (ending && fingersLeft === 0) touchGestureDropped = false;
                return;
            }
            if (!touchGestureOpen) {
                if (action !== 'MULTITOUCH_DOWN') return;
                if (frozen) { touchGestureDropped = true; return; }
                touchGestureOpen = true;
            } else if (ending) {
                touchGestureOpen = fingersLeft > 0;
            } else if (frozen) {
                return;
            }
            initBinaryTouchEncoder();

            // Extraire les touches et allTouches du message
            const touches = message.data.touches || [];
            const allTouches = message.data.allTouches || [];
            const timestamp = message.data.timestamp || performance.now();

            // Si aucune touche, ne rien envoyer
            if (touches.length === 0) {
                console.warn('[BinaryTouch] No touches to send for action:', action);
                return;
            }

            try {
                // Encoder en binaire avec TOUS les paramètres (touches, allTouches, timestamp)
                const binaryData = binaryTouchEncoder.encode(action, touches, allTouches, timestamp);

                // Vérifier que l'encodage a réussi
                if (!binaryData) {
                    console.error('[BinaryTouch] Encoding failed - falling back to JSON');
                    // B1: route on the control socket when present, else video socket.
                    controlSendObject(message.data);
                    return;
                }

                // Envoyer directement le buffer binaire
                // B1: touch rides the control socket when present so it isn't stuck
                // behind queued video; falls back to the video socket otherwise.
                controlSendBinary(binaryData);

                // Log pour debug (contrôlé par BINARY_TOUCH_DEBUG)
                if (BINARY_TOUCH_DEBUG) {
                    const jsonSize = JSON.stringify(message.data).length;
                    console.log(`[BinaryTouch] Sent ${action}:`, {
                        touchCount: touches.length,
                        allTouchesCount: allTouches.length,
                        binarySize: binaryData.byteLength + ' bytes',
                        jsonSize: jsonSize + ' bytes',
                        compression: ((1 - binaryData.byteLength / jsonSize) * 100).toFixed(1) + '% saved'
                    });
                }
            } catch (error) {
                console.error('[BinaryTouch] Encoding error:', error);
                // Fallback to JSON si erreur — B1: control socket when present.
                controlSendObject(message.data);
            }
        } else {
            // Autres messages: envoyer en JSON comme avant
            socket.sendObject(message.data);
        }
    }
}

self.addEventListener('message', async (message) => {
    if (message.data.action === 'INIT') {
        port = message.data.port;
        controlChannelPort = message.data.controlChannelPort || null;
        clientEventsEnabled = message.data.clientEvents === true;
        b1Param = message.data.b1Param || null;
        appVersion=parseInt(message.data.appVersion);
        debugMode = message.data.debug === true;


        let useBroadway = message.data.broadway;
        forceWebCodec = message.data.forceWebCodec === true;

        if (forceWebCodec) {
            // Skip the probe and force WebCodecs; switchToBroadway() now recovers
            // the hw decoder instead of demoting. Diagnostic A/B for the field.
            useBroadway = false;
            debugLog('forceWebCodec=1: probe skipped, Broadway demotion disabled (wc-recover)');
        } else if(!useBroadway) {
            const codecWorking = await isWebCodecsWorkingWithDecode();
            if(codecWorking) {
                console.log("webcodec functional");
            } else {
                console.log("webcodec broken");
                useBroadway = true;
            }
        }

        initCanvas(message.data.canvas, useBroadway);
        initted = true;
        if(postInitJobs.length > 0){
            postInitJobs.forEach(msg => messageHandler(msg));
            postInitJobs = []
        }
    } else if (message.data.action === 'RESIZE') {
        // Gestion du changement de résolution
        console.log("Resizing decoder to " + message.data.width + "x" + message.data.height);
        width = message.data.width;
        height = message.data.height;
        
        // Mettre à jour la configuration du décodeur si nous utilisons WebCodec
        if(decoder !== null && decoder.state !== 'closed') {
            try {
                // Reconfigurer le décodeur avec les nouvelles dimensions
                let config = {
                    codec: "avc1.",
                    codedHeight: height,
                    codedWidth: width,
                };
                
                // Ajouter le codec spécifique si nous l'avons déjà
                if (sps && sps.length > 7) {
                    for (let i = 5; i < 8; ++i) {
                        var h = sps[i].toString(16);
                        if (h.length < 2) {
                            h = '0' + h;
                        }
                        config.codec += h;
                    }
                } else {
                    // Codec par défaut si on n'a pas encore reçu de SPS
                    config.codec += "42002a";
                }
                
                console.log("Reconfiguring decoder with:", config);
                decoder.configure(config);
                // Same contract as headerMagic: after configure() a key frame is
                // required before any P-frame — gate P-frames until the next IDR
                // (the CLEAR_BUFFERS that follows requests one).
                awaitingKeyframe = true;

                self.postMessage({warning: "Résolution adaptée, en attente d'une nouvelle image clé..."});
            } catch (e) {
                console.error("Error reconfiguring decoder:", e);
                self.postMessage({error: "Erreur lors du changement de résolution: " + e.message});
                // En cas d'erreur, essayer de basculer vers Broadway
                switchToBroadway('resize-reconfigure-threw: ' + (e && e.message ? e.message : e));
            }
        } else if (broadwayDecoder !== null) {
            // Pour Broadway, nous n'avons pas besoin de reconfiguration explicite
            // Le décodeur s'ajustera automatiquement à la nouvelle résolution
            console.log("Broadway decoder will automatically adjust to new resolution on next keyframe");
            self.postMessage({warning: "En attente d'une nouvelle image clé..."});
        }
        
        // Ajuster le viewport WebGL
        if (gl) {
            gl.viewport(0, 0, width, height);
        }
    } else if (message.data.action === 'CANVAS_RESIZE') {
        // Gestion du redimensionnement du canvas (offscreen)
        console.log("Resizing canvas to " + message.data.width + "x" + message.data.height);
        
        // Accéder au canvas et le redimensionner
        const canvas = gl.canvas;
        canvas.width = message.data.width;
        canvas.height = message.data.height;
        
        // Ajuster le viewport WebGL pour correspondre aux nouvelles dimensions
        gl.viewport(0, 0, message.data.width, message.data.height);
        
        // Mettre à jour les variables globales
        width = message.data.width;
        height = message.data.height;
        
        self.postMessage({info: "Canvas resized to " + width + "x" + height});
    } else if (message.data.action === 'CLEAR_BUFFERS') {
        // Vider les tampons de frames en attente
        console.log("Clearing pending frames buffer, had " + pendingFrames.length + " frames");
        
        // Nettoyer en conservant éventuellement la dernière frame pour éviter
        // l'écran noir. Les frames qu'on jette sont des VideoFrame GPU : il faut
        // les close() sinon elles fuient (sinon pendingFrames=[] perd la réf sans
        // libérer le GPU).
        if (pendingFrames.length > 0) {
            const lastFrame = pendingFrames.pop();
            for (const f of pendingFrames) {
                if (f && f.close) { try { f.close(); m.vfLive--; } catch (e) { /* already closed */ } }
            }
            pendingFrames = lastFrame ? [lastFrame] : [];
        } else {
            pendingFrames = [];
        }
        
        // Réinitialiser l'état du décodeur si nécessaire
        underflow = pendingFrames.length === 0;
        
        // Demander une nouvelle frame-clé
        if (socket && socket.readyState === WebSocket.OPEN) {
            socket.sendObject({action: "REQUEST_KEYFRAME"});
        }
    } else if (message.data.action === 'RESET_AA_PROFILE') {
        if (socket && socket.readyState === WebSocket.OPEN) {
            console.log("Sending RESET_AA_PROFILE to Android");
            socket.sendObject({action: "RESET_AA_PROFILE"});
        }
    } else if (message.data.action === 'START_HEADUNIT_SERVER') {
        // #667: the page's button. Not kept for later: a press the phone did not hear is said to
        // the driver (server-button.js), who presses again.
        if (socket && socket.readyState === WebSocket.OPEN) {
            socket.sendObject({action: "START_HEADUNIT_SERVER"});
        }
    } else if (message.data.action === 'RECONNECT_LOCAL') {
        // #354: the phone announced a service stop and the page has no internet to
        // reload itself. The stream is local, so leave the shutdown state and go
        // through the normal reconnect cycle (backoff, rediscovery, fresh sockets).
        if (isServerShuttingDown) {
            isServerShuttingDown = false;
            // A forceReconnect() cut short by the shutdown leaves this latched.
            forceReconnectPending = false;
            debugLog('server shutdown without internet: reconnecting locally');
            forceReconnect('server shutdown, local reconnect');
        }
    } else if (message.data.action === 'CLIENT_EVENT') {
        // Telemetry from the page (the full overlay): relayed to the phone with the
        // worker's own records, never sent to a phone that did not ask for it.
        if (message.data.event && typeof message.data.event === 'object') {
            queueClientEvent(message.data.event);
        }
    } else if (message.data.action === 'VISIBILITY') {
        // Relayed by main.js from document.visibilitychange. A worker cannot see
        // page visibility itself; this is what lets workerWasSuspended() tell a
        // REAL backgrounding (phone call) from a CPU-starved event loop.
        pageHidden = message.data.hidden === true;
        if (pageHidden) {
            lastVisibilityHiddenAt = Date.now();
        }
        // #557: both ways. Frames that arrived while hidden say nothing about a visible freeze.
        pauseFreezeTracking(Date.now());
        debugLog('page visibility: ' + (pageHidden ? 'hidden' : 'visible'));
    } else if(!initted) {
        postInitJobs.push(message);
    } else {
        messageHandler(message)
    }
});

// A rejected promise (the INIT and reconnect bodies are async) raises no `error`
// event on the Worker object and was lost: keep at least a trace of it.
self.addEventListener('unhandledrejection', (e) => {
    debugLog('unhandled rejection: ' + (e && e.reason ? (e.reason.message || String(e.reason)) : 'unknown'));
});

// Last statement of the script: tells main.js the worker loaded entirely (both
// importScripts included). An `error` event after this is an exception the worker
// survived, not a dead worker.
self.postMessage({workerReady: true});