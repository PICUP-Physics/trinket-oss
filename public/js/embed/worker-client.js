(function(root) {
  'use strict';

  // #108: page side of the worker channel. Owns the worker's lifecycle and
  // correlates replies to runs.
  //
  // Stop is worker.terminate() — unconditional, and the whole reason this
  // exists. A terminated worker cannot be reused, so a replacement is created
  // lazily on the next run.

  var PROTOCOL_VERSION = 1;   // must match pyodide-worker.js
  var seq = 0;

  function createWorkerClient(options) {
    var opts = options || {};
    var WorkerCtor = opts.WorkerCtor || (typeof Worker !== 'undefined' ? Worker : null);
    if (!WorkerCtor) throw new Error('Web Workers are not available');

    var worker = null;
    var current = null;        // { id, resolve } for the in-flight run
    var ready = false;         // has THIS worker finished booting Pyodide?
    var readyInfo = null;      // the ready message (carries pyodideVersion)
    var pending = {};          // id -> resolve, for request/response messages
    var readyWaiters = [];     // resolvers waiting on that boot
    var figureWorker = null;   // the worker whose figures are on the page

    function settle() {
      var run = current;
      current = null;
      if (run) run.resolve();
    }

    function onMessage(e) {
      var msg = (e && e.data) || {};

      // Lifecycle and streaming messages are not tied to a specific run.
      if (msg.type === 'ready') {
        ready = true;
        readyInfo = msg;
        var waiters = readyWaiters;
        readyWaiters = [];
        waiters.forEach(function(resolve) { resolve(); });
        if (opts.onReady) opts.onReady(msg);
        return;
      }
      if (msg.type === 'stdout') { if (opts.onStdout) opts.onStdout(msg.text); return; }
      if (msg.type === 'stderr') { if (opts.onStderr) opts.onStderr(msg.text); return; }

      // One typeset result (features.mathOutput). Scoped to the LIVE WORKER,
      // like `figure` below and unlike `current`-scoped messages.
      //
      // Run scoping would be wrong here for the reason the figure comment
      // spells out: settle() nulls `current` when the program ends, so a card
      // still in flight would be dropped. Worker scoping costs nothing that
      // run scoping costs. Ordering against the text stream is untouched,
      // because a single worker's messages arrive in the order it posted them
      // and the page queues cards and program text in one buffer. What it buys
      // is that a card posted in the instant before a Stop cannot land in the
      // NEXT run's console, which is exactly what `figure` guards against.
      if (msg.type === 'rich') {
        if (e.target !== worker) return;
        if (opts.onRich) opts.onRich(msg.json);
        return;
      }

      // input() cannot block in a worker — there is no SharedArrayBuffer in an
      // embed, so Atomics.wait is unavailable. The worker suspends on a promise
      // and we answer it here. Scoped to the current run so a prompt from a
      // worker we already replaced is ignored rather than answered.
      if (msg.type === 'input-request') {
        if (!current || msg.id !== current.id) return;
        var answer = opts.onInputRequest
          ? Promise.resolve(opts.onInputRequest(msg.prompt))
          : Promise.resolve('');          // never hang on a prompt nobody can answer
        answer.then(function(value) {
          // A stop may have replaced the worker while the student was typing.
          if (worker && current && current.id === msg.id) {
            worker.postMessage({ type: 'stdin-reply', id: msg.id, value: String(value) });
          }
        });
        return;
      }

      // A figure belongs to a WORKER, not to a run: a figure from a worker we
      // already replaced must not paint over the new run's output, but a figure
      // from the live worker stays interactive after its program has ended.
      if (msg.type === 'figure') {
        // Scoped to the LIVE WORKER, not to the run. The run scoping was too
        // tight: settle() nulls `current` when the program ends, so every frame
        // after that was dropped -- and a matplotlib figure outlives its run.
        // Pan, zoom, home and resize all act on a finished plot, Python handles
        // them and sends a frame, and the page threw it away. The figure simply
        // stopped responding once the program was done.
        //
        // Save had this bug first (#252) and was fixed with a `kind === 'save'`
        // exemption. That exemption is gone: scoping to the live worker
        // subsumes it, because a save reply is late for exactly the same reason
        // an interactive frame is late. The narrow fix had solved the one kind
        // anybody had tested.
        //
        // `e.target !== worker` keeps the property the scoping exists for --
        // a REPLACED worker cannot paint over the new run's output, because it
        // is not this worker. A finished-but-live worker still can, which is
        // exactly what we want.
        if (e.target !== worker) return;
        figureWorker = worker;
        if (opts.onFigure) opts.onFigure(msg);
        return;
      }

      // Scene updates from the vpython transport. NOT scoped to `current` like
      // figures — deliberately: a vpython scene outlives its run (the program
      // ends, the scene stays live and browser-paced), so ops legitimately
      // arrive after settle() nulls `current`. Staleness is handled by the
      // `generation` tag the kernel stamps on every package instead: the page
      // bumps the generation on re-run and drops ops from an older scene.
      if (msg.type === 'scene-ops') {
        if (opts.onSceneOps) opts.onSceneOps(msg);
        return;
      }

      // Request/response replies (the variable explorer). Not tied to a run:
      // they are asked for AFTER a run finishes, when the worker is idle.
      if (msg.type === 'snapshot-result') {
        var done = pending[msg.id];
        if (!done) return;
        delete pending[msg.id];
        var parsed = [];
        try { parsed = msg.json ? JSON.parse(msg.json) : []; } catch (e) { parsed = []; }
        done(parsed);
        return;
      }

      // A boot failure carries no run id — it happened before any run existed.
      // The id check below would drop it, leaving the page waiting on a worker
      // that will never become ready. Report it and settle whatever is waiting.
      if (msg.type === 'error' && (msg.id === null || msg.id === undefined)) {
        if (opts.onError) opts.onError(msg.traceback);
        settle();
        return;
      }

      // Everything below completes a run. A reply from a worker we already
      // replaced carries a stale id and must NOT settle the current run —
      // otherwise stopping and immediately re-running would end the new run the
      // moment the dead worker's last message arrived.
      if (!current || msg.id !== current.id) return;

      if (msg.type === 'error') {
        if (opts.onError) opts.onError(msg.traceback);
        settle();
        return;
      }
      if (msg.type === 'done') { settle(); return; }
    }

    function ensureWorker() {
      if (worker) return worker;
      ready = false;
      readyWaiters = [];
      // A MODULE worker. Pyodide 314.x (Python 3.14) dropped classic workers
      // outright ("Classic web workers are not supported"), and a module worker
      // boots fine at 0.28.1, 0.29.4 and 314.0.6 alike — so this is backward
      // compatible and can land before any version bump (picup #215).
      worker = new WorkerCtor(opts.workerUrl, { type: 'module' });
      worker.onmessage = onMessage;
      worker.postMessage({
        type: 'init',
        v: PROTOCOL_VERSION,
        pyodideUrl: opts.pyodideUrl,
        indexURL: opts.indexURL,
        // The page owns the variable-explorer helper source; the worker runs it
        // verbatim so the two runtimes cannot show different variables.
        varsHelper: opts.varsHelper || '',
        // The typeset-math helper's URL, empty when features.mathOutput is off.
        // The page owns the flag and the cache-prefixed asset path; the worker
        // fetches what it is given and never decides either.
        displayUrl: opts.displayUrl || ''
      });
      return worker;
    }

    // Booting Pyodide in the worker takes seconds. A `run` posted before that
    // finishes is answered "Python is not ready yet", so runs wait here instead.
    function whenReady() {
      if (ready) return Promise.resolve();
      return new Promise(function(resolve) { readyWaiters.push(resolve); });
    }

    ensureWorker();

    return {
      run: function(source, files, opts2) {
        var w = ensureWorker();
        var id = 'run-' + (++seq);
        return new Promise(function(resolve) {
          current = { id: id, resolve: resolve };
          whenReady().then(function() {
            // stop() may have replaced the worker, or another run started,
            // while Pyodide was still booting.
            if (worker === w && current && current.id === id) {
              var runMsg = { type: 'run', id: id, source: source, files: files || null,
                             transformUrl: opts.transformUrl,
                             graphicWidth: (opts2 && opts2.graphicWidth) || 0 };
              // Data files that have grown too big to send: the worker removes
              // the copy an earlier run left. Added only when there are some.
              if (opts2 && opts2.removeFiles && opts2.removeFiles.length) {
                runMsg.removeFiles = opts2.removeFiles;
              }
              // The worker VPython path (spec 2026-08-10) needs the wheel to
              // install and the scene generation to tag its ops with. Added
              // ONLY for a vpython run, so an ordinary python3 run message is
              // byte-for-byte what it always was.
              if (opts2 && opts2.vpython) {
                runMsg.vpython = true;
                runMsg.wheelUrl = opts2.wheelUrl;
                runMsg.sceneGeneration = opts2.sceneGeneration | 0;
              }
              w.postMessage(runMsg);
            }
          });
        });
      },

      // Unconditional. Works for `while True: pass`, which cooperative
      // cancellation can never reach.
      stop: function() {
        if (worker) { worker.terminate(); worker = null; }
        settle();
      },

      // Throw the interpreter away WITHOUT it being a Stop: the next run() boots
      // a fresh one, with a fresh Python namespace.
      //
      // Same mechanism as stop() and named differently on purpose — the caller's
      // intent is "start clean", not "kill what is running", and the two are read
      // in very different places. The worker VPython path (spec 2026-08-10) is
      // the one caller: on this host a Run is a fresh program from the top, and
      // vpython's `scene = canvas()` at import time makes that unavoidable
      // besides (see V7a in the design spec). Ordinary python3 runs never call
      // this and keep their accumulating namespace.
      //
      // Returns whether there WAS an interpreter to discard, so the page can
      // tell a student whose console session just went with it — and stay quiet
      // when nothing was lost.
      discardWorker: function() {
        var had = !!worker;
        if (worker) { worker.terminate(); worker = null; }
        settle();
        return had;
      },

      // One REPL statement. Same channel and same correlation as run(), so
      // stop() and the id matching apply unchanged; only the mode differs.
      pushRepl: function(source) {
        var w = ensureWorker();
        var id = 'repl-' + (++seq);
        return new Promise(function(resolve) {
          current = { id: id, resolve: resolve };
          whenReady().then(function() {
            if (worker === w && current && current.id === id) {
              w.postMessage({ type: 'run', id: id, mode: 'repl', source: source });
            }
          });
        });
      },

      // Post-run namespace snapshot for the Variables panel. VARS_HELPER already
      // produces JSON and the page already parses it, so this is a transport
      // change with no logic change — nothing live crosses the channel.
      snapshot: function() {
        // A stop terminates the worker and discards the namespace, so there is
        // nothing to snapshot and nothing will ever reply. Resolve empty rather
        // than leaving the caller waiting.
        if (!worker) return Promise.resolve([]);
        var w = worker;
        var id = 'snap-' + (++seq);
        return new Promise(function(resolve) {
          pending[id] = resolve;
          w.postMessage({ type: 'snapshot', id: id });
        });
      },

      // Toolbar clicks and mouse events, back to the figure's manager.
      // Returns whether the message actually went anywhere. It used to return
      // nothing and drop the frame in silence when there is no worker (after a
      // Stop, or before the first run), which is fine for a toolbar click that
      // nobody is waiting on -- but the plot-style panel's Save PNG asks this
      // side whether it took the request, and answers the student "Saved" on
      // the strength of it. Silence became a lie: click Stop, click Save, get
      // "Saved" and no file.
      //
      // "A worker exists" is not enough either. A console statement after a
      // Stop boots a FRESH worker (pushRepl -> ensureWorker) while the old
      // figure stays on the page, and that worker has no figure managers and
      // has never run MPL_SETUP: the frame is posted, the worker swallows the
      // error, nothing ever replies, and Save said "Saved" again. So the frame
      // goes only to the worker the figures came from.
      sendMplEvent: function(figureId, content) {
        if (!worker || worker !== figureWorker) return false;
        worker.postMessage({ type: 'mpl-event', figureId: figureId, content: content });
        return true;
      },

      // Browser events — or the bare pacing trigger `[{"trigger":1}]` — to the
      // vpython transport in the worker (spec 2026-08-10).
      // `events` is a JSON array string in glowcomm's wire format.
      sendSceneEvent: function(events) {
        if (worker) {
          worker.postMessage({ type: 'scene-event', events: String(events) });
        }
      },

      // Resolves when the worker's Pyodide has booted, with the ready message.
      // Lets the page show a banner without booting a SECOND interpreter on the
      // main thread just to read sys.version.
      ready: function() { return whenReady().then(function() { return readyInfo || {}; }); },

      // Has the CURRENT worker finished booting Pyodide? The synchronous
      // counterpart of ready(), for a caller that must decide NOW whether the
      // next run is going to wait on a boot -- the page's "Loading Python
      // (Pyodide)…" status line, which only a boot ever completes (#333).
      //
      // `ready` alone is not enough: it is reset when a replacement worker is
      // CREATED, not when the old one is destroyed, so after stop() or
      // discardWorker() it would still read true for a worker that no longer
      // exists -- and the cold boot that follows would be announced by nothing.
      isReady: function() { return !!worker && ready; },

      isRunning: function() { return !!current; },

      dispose: function() {
        if (worker) { worker.terminate(); worker = null; }
        current = null;
      }
    };
  }

  var api = { createWorkerClient: createWorkerClient, PROTOCOL_VERSION: PROTOCOL_VERSION };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root && root.TrinketIO && root.TrinketIO.export) root.TrinketIO.export('embed.workerClient', api);
})(typeof window !== 'undefined' ? window : this);
