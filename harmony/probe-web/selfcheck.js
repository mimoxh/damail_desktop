/* DaMail HarmonyOS ArkWeb self-check probe (served same-origin by the damail-core loopback gateway). */
(function () {
  'use strict';

  var TOTAL = 5;
  var state = {
    startedAt: 0,
    finishedAt: 0,
    env: null,
    checks: {},
    summary: null
  };

  function log(line) {
    try {
      console.log('[DamailProbe] ' + line);
    } catch (_) {
      /* ignore */
    }
  }

  function safeHostPath(url) {
    try {
      var u = new URL(url, location.href);
      return u.origin + u.pathname;
    } catch (_) {
      return String(url);
    }
  }

  function collectEnv() {
    var nativeKeys = [];
    if (window.dmNative) {
      nativeKeys = Object.keys(window.dmNative);
    }
    return {
      href: safeHostPath(location.href),
      origin: location.origin,
      protocol: location.protocol,
      hostname: location.hostname,
      port: location.port,
      isSecureContext: !!window.isSecureContext,
      userAgent: navigator.userAgent,
      documentCookie: document.cookie,
      hasDmGwAuthCookieVisible: document.cookie.indexOf('dm_gw_auth') !== -1,
      hasDmNative: !!window.dmNative,
      nativeKeys: nativeKeys,
      crossOriginIsolated: !!window.crossOriginIsolated,
      devicePixelRatio: window.devicePixelRatio || 1
    };
  }

  function waitForNative(timeoutMs) {
    var deadline = Date.now() + timeoutMs;
    return new Promise(function (resolve) {
      (function poll() {
        if (window.dmNative && typeof window.dmNative.reportSummary === 'function') {
          resolve(true);
          return;
        }
        if (Date.now() >= deadline) {
          resolve(false);
          return;
        }
        setTimeout(poll, 100);
      })();
    });
  }

  // ---------------------------------------------------------------------------
  // 1. Loopback gateway same-origin + cookie + Host/Origin/Sec-Fetch-Site + cross-origin
  // ---------------------------------------------------------------------------
  async function checkGatewaySecurity() {
    var details = {
      sameOriginHealth: null,
      cookieHttpOnly: false,
      cookieVisibleToJs: document.cookie.indexOf('dm_gw_auth') !== -1,
      headerMatrix: null,
      browserCrossOriginRejected: false,
      browserCrossOriginDetail: '',
      bootstrapSetCookie: null
    };

    var healthResp = await fetch('/__mobile_health', { cache: 'no-store' });
    var healthJson = await healthResp.json();
    details.sameOriginHealth = {
      status: healthResp.status,
      ok: healthResp.ok,
      body: healthJson
    };

    var matrixResp = await fetch('/api/probe/header-matrix', { cache: 'no-store' });
    var matrix = await matrixResp.json();
    details.headerMatrix = matrix;
    details.bootstrapSetCookie = matrix.bootstrapCookie || null;

    // HttpOnly: the gateway cookie must never be readable from page JS; yet authenticated
    // same-origin fetch above succeeded, proving the browser carried it automatically.
    details.cookieHttpOnly = details.cookieVisibleToJs === false && !!matrix.bootstrapCookie && matrix.bootstrapCookie.ok === true;

    // Real browser cross-origin (same host, different port -> same-site but cross-origin).
    // The mock upstream answers without CORS headers, so fetch() must reject instead of
    // exposing the response to the page.
    if (matrix.mockPort) {
      var crossUrl = 'http://' + location.hostname + ':' + matrix.mockPort + '/api/probe/echo';
      try {
        var crossResp = await fetch(crossUrl, { cache: 'no-store' });
        details.browserCrossOriginRejected = false;
        details.browserCrossOriginDetail = 'unexpectedly resolved status=' + crossResp.status;
      } catch (err) {
        details.browserCrossOriginRejected = true;
        details.browserCrossOriginDetail = String(err);
      }
    }

    var sameOriginOk = healthResp.ok && healthJson && healthJson.ok === true;
    var matrixOk = !!(matrix && matrix.allOk === true);
    var pass = sameOriginOk && details.cookieHttpOnly && matrixOk && details.browserCrossOriginRejected;
    return {
      ok: pass,
      details: details,
      note: 'loopback=' + sameOriginOk + ', httpOnlyCookie=' + details.cookieHttpOnly +
        ', headerMatrix=' + matrixOk + ', browserCrossOriginRejected=' + details.browserCrossOriginRejected
    };
  }

  // ---------------------------------------------------------------------------
  // 2. EventSource SSE continuous frames + simulate background drop & ensure_alive reconnect
  // ---------------------------------------------------------------------------
  function runSseProbe(minFrames, timeoutMs) {
    return new Promise(function (resolve) {
      var frames = [];
      var errors = [];
      var t0 = performance.now();
      var opened = false;
      var finished = false;
      var es = new EventSource('/api/v1/events');
      var timer = setTimeout(function () {
        finish('timeout');
      }, timeoutMs);

      function finish(reason) {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        try { es.close(); } catch (_) { /* ignore */ }
        var arrivals = frames.map(function (f) { return f.atMs; });
        var events = frames.map(function (f) { return f.parsed; });
        var seqMonotonic = events.length >= 2 && events.every(function (ev, i) {
          return !ev || typeof ev.seq !== 'number' || i === 0 || ev.seq > events[i - 1].seq;
        });
        var deltas = [];
        for (var i = 1; i < arrivals.length; i++) {
          deltas.push(Math.round(arrivals[i] - arrivals[i - 1]));
        }
        resolve({
          reason: reason,
          opened: opened,
          count: frames.length,
          frames: events,
          arrivalMs: arrivals,
          deltasMs: deltas,
          firstAtMs: arrivals.length ? Math.round(arrivals[0]) : null,
          lastAtMs: arrivals.length ? Math.round(arrivals[arrivals.length - 1]) : null,
          seqMonotonic: seqMonotonic,
          errors: errors
        });
      }

      es.onopen = function () {
        opened = true;
      };
      es.onmessage = function (ev) {
        var parsed = null;
        try { parsed = JSON.parse(ev.data); } catch (_) { parsed = null; }
        frames.push({ atMs: performance.now() - t0, parsed: parsed, raw: String(ev.data) });
        if (frames.length >= minFrames) {
          finish('minFramesReached');
        }
      };
      es.onerror = function () {
        errors.push({ atMs: Math.round(performance.now() - t0), readyState: es.readyState });
      };
    });
  }

  async function checkSseAndSelfHeal() {
    var phase = null;
    try { phase = sessionStorage.getItem('dm_probe_phase'); } catch (_) { /* ignore */ }

    if (phase === 'after_heal') {
      var saved = null;
      try {
        saved = JSON.parse(sessionStorage.getItem('dm_probe_sse_before') || 'null');
      } catch (_) {
        saved = null;
      }
      try {
        sessionStorage.removeItem('dm_probe_phase');
        sessionStorage.removeItem('dm_probe_sse_before');
      } catch (_) { /* ignore */ }

      var after = await runSseProbe(3, 9000);
      var before = saved ? saved.before : null;
      var ensureHealthy = saved ? saved.ensureHealthy : null;
      var dropped = saved ? saved.dropped : null;
      var healed = saved ? saved.healed : null;

      var pass = !!(before && before.count >= 3 && before.seqMonotonic &&
        ensureHealthy && ensureHealthy.restarted === false &&
        dropped && dropped.dropped === true &&
        healed && healed.restarted === true && typeof healed.bootstrapUrl === 'string' &&
        after.count >= 3 && after.seqMonotonic);

      return {
        ok: pass,
        note: 'sseFramesBefore=' + (before ? before.count : 0) +
          ', healthyNoRestart=' + (ensureHealthy ? String(ensureHealthy.restarted === false) : 'false') +
          ', drop=' + (dropped ? String(dropped.dropped === true) : 'false') +
          ', healedRestarted=' + (healed ? String(healed.restarted === true) : 'false') +
          ', sseFramesAfter=' + after.count,
        details: {
          phase: 'after_heal',
          before: before,
          ensureWhileHealthy: ensureHealthy,
          simulatedDrop: dropped,
          ensureAfterDrop: healed,
          after: after,
          pageOriginAfterReload: location.origin
        }
      };
    }

    // First phase: capture SSE frames, verify ensureAlive is a no-op while healthy,
    // simulate OS listener drop, ensureAlive must rebind + issue a fresh bootstrap URL,
    // then reload the WebView through that bootstrap URL (sets the HttpOnly cookie again).
    var beforeSse = await runSseProbe(3, 9000);
    var result = {
      ok: false,
      note: 'phase1: frames=' + beforeSse.count + ', requesting self-heal reload',
      pending: true,
      details: { phase: 'before_heal', before: beforeSse }
    };

    if (!window.dmNative || typeof window.dmNative.ensureGatewayAlive !== 'function') {
      result.pending = false;
      result.note = 'dmNative bridge unavailable; cannot exercise ensureGatewayAlive';
      return result;
    }

    try {
      var ensureHealthy = JSON.parse(await window.dmNative.ensureGatewayAlive('/__probe/'));
      var dropped = JSON.parse(await window.dmNative.simulateGatewayDrop());
      var healed = JSON.parse(await window.dmNative.ensureGatewayAlive('/__probe/'));
      result.details.ensureWhileHealthy = ensureHealthy;
      result.details.simulatedDrop = dropped;
      result.details.ensureAfterDrop = healed;

      if (healed && healed.restarted === true && typeof healed.bootstrapUrl === 'string' && healed.bootstrapUrl.length > 0) {
        try {
          sessionStorage.setItem('dm_probe_phase', 'after_heal');
          sessionStorage.setItem('dm_probe_sse_before', JSON.stringify({
            before: beforeSse,
            ensureHealthy: ensureHealthy,
            dropped: dropped,
            healed: healed
          }));
        } catch (_) { /* ignore */ }
        log('phase1 complete (frames=' + beforeSse.count + '), reloading via fresh bootstrapUrl');
        setTimeout(function () {
          location.replace(healed.bootstrapUrl);
        }, 50);
        return result;
      }
      result.note = 'phase1: ensureGatewayAlive did not report restarted=true';
      return result;
    } catch (err) {
      result.note = 'phase1 error: ' + String(err);
      return result;
    }
  }

  // ---------------------------------------------------------------------------
  // 3. fetch + ReadableStream chunk timestamps on POST /api/admin/assistant/chat
  // ---------------------------------------------------------------------------
  async function checkStreamingFetch() {
    var t0 = performance.now();
    var resp = await fetch('/api/admin/assistant/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'harmony probe' }], stream: true }),
      cache: 'no-store'
    });
    var details = {
      status: resp.status,
      ok: resp.ok,
      contentType: resp.headers.get('content-type'),
      hasBody: !!resp.body,
      chunks: []
    };
    if (!resp.body) {
      return { ok: false, note: 'response.body is null', details: details };
    }
    var reader = resp.body.getReader();
    var decoder = new TextDecoder();
    var fullText = '';
    while (true) {
      var step = await reader.read();
      if (step.done) break;
      var atMs = Math.round(performance.now() - t0);
      var text = decoder.decode(step.value, { stream: true });
      fullText += text;
      details.chunks.push({ atMs: atMs, bytes: step.value.byteLength, text: text });
    }
    details.totalText = fullText;
    details.chunkCount = details.chunks.length;
    details.firstChunkAtMs = details.chunks.length ? details.chunks[0].atMs : null;
    details.lastChunkAtMs = details.chunks.length ? details.chunks[details.chunks.length - 1].atMs : null;
    details.spanMs = details.chunks.length ? details.lastChunkAtMs - details.firstChunkAtMs : 0;
    details.timestamps = details.chunks.map(function (c) { return c.atMs; });

    var pass = resp.ok && details.chunkCount >= 3 && details.spanMs >= 300 && fullText.indexOf('chunk-') !== -1;
    return {
      ok: pass,
      note: 'chunks=' + details.chunkCount + ', spanMs=' + details.spanMs + ', status=' + resp.status,
      details: details
    };
  }

  // ---------------------------------------------------------------------------
  // 4. No-script sandboxed iframe (srcdoc) loading the same-origin inline PNG attachment
  // ---------------------------------------------------------------------------
  function checkSandboxedInlinePng() {
    return new Promise(function (resolve) {
      var host = document.getElementById('frame-host');
      if (!host) {
        resolve({ ok: false, note: 'frame-host missing', details: {} });
        return;
      }
      host.innerHTML = '';
      var iframe = document.createElement('iframe');
      iframe.setAttribute('sandbox', 'allow-same-origin allow-popups allow-popups-to-escape-sandbox');
      iframe.setAttribute('title', 'inline-png-probe');
      iframe.srcdoc = '<!doctype html><html><body style="margin:0">' +
        '<img id="inline-img" src="/api/v1/messages/1/attachments/0?inline=1" alt="probe"></body></html>';
      host.appendChild(iframe);

      var start = performance.now();
      var sawImage = false;
      var lastError = '';
      var timer = setInterval(function () {
        var elapsed = Math.round(performance.now() - start);
        try {
          var doc = iframe.contentDocument;
          var img = doc ? doc.getElementById('inline-img') : null;
          if (img) {
            sawImage = true;
            if (img.complete) {
              clearInterval(timer);
              var width = img.naturalWidth;
              var height = img.naturalHeight;
              resolve({
                ok: width > 0 && height > 0,
                note: 'complete=' + img.complete + ', naturalWidth=' + width + ', naturalHeight=' + height,
                details: {
                  sandbox: iframe.getAttribute('sandbox'),
                  srcdocHasScript: iframe.srcdoc.indexOf('<script') !== -1,
                  src: img.src,
                  currentSrc: img.currentSrc,
                  complete: img.complete,
                  naturalWidth: width,
                  naturalHeight: height,
                  elapsedMs: elapsed
                }
              });
              return;
            }
          }
        } catch (err) {
          lastError = String(err);
        }
        if (elapsed > 9000) {
          clearInterval(timer);
          resolve({
            ok: false,
            note: 'timeout (sawImage=' + sawImage + ')' + (lastError ? ', err=' + lastError : ''),
            details: { sawImage: sawImage, lastError: lastError, elapsedMs: elapsed }
          });
        }
      }, 50);
    });
  }

  // ---------------------------------------------------------------------------
  // 5. @ohos.security.asset 32B master key write + read-back (ArkTS side)
  // ---------------------------------------------------------------------------
  async function checkAssetStore() {
    if (!window.dmNative || typeof window.dmNative.runAssetProbe !== 'function') {
      return { ok: false, note: 'dmNative.runAssetProbe unavailable (requires ArkTS native proxy)', details: {} };
    }
    try {
      var raw = await window.dmNative.runAssetProbe();
      var parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      return {
        ok: !!(parsed && parsed.ok === true),
        note: parsed ? ('keyLength=' + parsed.keyLength + ', reusedExisting=' + parsed.reusedExisting + ', equal=' + parsed.equal + ', fingerprint=' + (parsed.fingerprint || '') + (parsed.error ? ', error=' + parsed.error : '')) : 'empty result',
        details: parsed || {}
      };
    } catch (err) {
      return { ok: false, note: 'runAssetProbe threw: ' + String(err), details: {} };
    }
  }

  // ---------------------------------------------------------------------------
  // UI + orchestration
  // ---------------------------------------------------------------------------
  function render() {
    var passCount = 0;
    var doneCount = 0;
    var pendingCount = 0;
    var items = document.querySelectorAll('li.check');
    for (var i = 0; i < items.length; i++) {
      var id = items[i].getAttribute('data-id');
      var check = state.checks[id];
      var badge = items[i].querySelector('.badge');
      var detail = items[i].querySelector('.detail');
      items[i].className = 'check pending';
      if (check) {
        if (check.pending) {
          pendingCount++;
          items[i].className = 'check pending';
          badge.textContent = '重载中';
          detail.textContent = check.note || '';
        } else if (check.ok) {
          passCount++;
          doneCount++;
          items[i].className = 'check pass';
          badge.textContent = '通过';
          detail.textContent = check.note || '';
        } else {
          doneCount++;
          items[i].className = 'check fail';
          badge.textContent = '失败';
          detail.textContent = check.note || '';
        }
      } else {
        badge.textContent = '待测';
        detail.textContent = '';
      }
    }

    var summaryEl = document.getElementById('summary');
    var allDone = state.finishedAt > 0;
    if (pendingCount > 0) {
      summaryEl.className = 'pending';
      summaryEl.textContent = '自检进行中：等待 reload 后继续（已通过 ' + passCount + '/' + TOTAL + '）';
    } else if (allDone) {
      summaryEl.className = passCount === TOTAL ? 'ok' : 'bad';
      summaryEl.textContent = '自检完成：' + passCount + '/' + TOTAL + ' 项通过';
    } else {
      summaryEl.className = 'pending';
      summaryEl.textContent = '自检运行中… 已通过 ' + passCount + '/' + TOTAL;
    }

    var envEl = document.getElementById('env');
    if (state.env) {
      envEl.textContent = state.env.origin + ' · ' + state.env.protocol + ' · secureContext=' +
        state.env.isSecureContext + ' · dmNative=' + state.env.hasDmNative +
        ' · cookieVisible=' + state.env.hasDmGwAuthCookieVisible + ' · UA=' + state.env.userAgent;
    }

    var rawEl = document.getElementById('raw');
    if (rawEl) {
      rawEl.textContent = JSON.stringify(state, null, 2);
    }
    document.title = 'DAMAIL_PROBE ' + passCount + '/' + TOTAL + (pendingCount ? ' pending' : (allDone ? ' done' : ''));
  }

  function reportToNative() {
    try {
      var summary = {
        ok: state.summary ? state.summary.passCount : 0,
        total: TOTAL,
        passCount: state.summary ? state.summary.passCount : 0,
        pending: state.summary ? state.summary.pendingCount : 0,
        env: state.env,
        checks: state.checks,
        finishedAt: state.finishedAt,
        page: safeHostPath(location.href)
      };
      if (window.dmNative && typeof window.dmNative.reportSummary === 'function') {
        window.dmNative.reportSummary(JSON.stringify(summary));
      }
    } catch (err) {
      log('reportToNative failed: ' + String(err));
    }
  }

  async function runAll() {
    if (window.__dmProbeRunning) return;
    window.__dmProbeRunning = true;
    try {
      state.startedAt = Date.now();
      state.finishedAt = 0;
      state.checks = {};
      try {
        if (window.dmNative && typeof window.dmNative.enterProbeMode === 'function') {
          window.dmNative.enterProbeMode();
        }
      } catch (_) {
        /* ignore */
      }
      state.env = collectEnv();
      render();
      log('start ' + JSON.stringify({ origin: state.env.origin, hasDmNative: state.env.hasDmNative, keys: state.env.nativeKeys }));

      await waitForNative(2500);
      state.env = collectEnv();

      // Check 1
      try {
        var c1 = await checkGatewaySecurity();
        state.checks['1'] = c1;
        log('check1 ' + c1.ok + ' ' + c1.note);
      } catch (err) {
        state.checks['1'] = { ok: false, note: 'threw: ' + String(err) };
        log('check1 threw ' + String(err));
      }
      render();

      // Check 2 (may trigger reload before checks 3-5)
      var phase = null;
      try { phase = sessionStorage.getItem('dm_probe_phase'); } catch (_) { /* ignore */ }
      try {
        var c2 = await checkSseAndSelfHeal();
        state.checks['2'] = c2;
        log('check2 ' + (c2.pending ? 'pending' : c2.ok) + ' ' + c2.note);
      } catch (err) {
        state.checks['2'] = { ok: false, note: 'threw: ' + String(err) };
        log('check2 threw ' + String(err));
      }
      render();

      if (state.checks['2'] && state.checks['2'].pending) {
        state.summary = { passCount: countPass(), pendingCount: 1 };
        reportToNative();
        return;
      }
      if (phase === 'after_heal') {
        log('resumed after self-heal reload; running checks 3-5');
      }

      // Check 3
      try {
        var c3 = await checkStreamingFetch();
        state.checks['3'] = c3;
        log('check3 ' + c3.ok + ' ' + c3.note);
      } catch (err) {
        state.checks['3'] = { ok: false, note: 'threw: ' + String(err) };
        log('check3 threw ' + String(err));
      }
      render();

      // Check 4
      try {
        var c4 = await checkSandboxedInlinePng();
        state.checks['4'] = c4;
        log('check4 ' + c4.ok + ' ' + c4.note);
      } catch (err) {
        state.checks['4'] = { ok: false, note: 'threw: ' + String(err) };
        log('check4 threw ' + String(err));
      }
      render();

      // Check 5
      try {
        var c5 = await checkAssetStore();
        state.checks['5'] = c5;
        log('check5 ' + c5.ok + ' ' + c5.note);
      } catch (err) {
        state.checks['5'] = { ok: false, note: 'threw: ' + String(err) };
        log('check5 threw ' + String(err));
      }

      state.finishedAt = Date.now();
      state.summary = { passCount: countPass(), pendingCount: 0 };
      render();
      log('finished ' + state.summary.passCount + '/' + TOTAL);
      reportToNative();
      try {
        if (window.dmNative && typeof window.dmNative.exitProbeMode === 'function') {
          window.dmNative.exitProbeMode();
        }
      } catch (_) {
        /* ignore */
      }
    } finally {
      window.__dmProbeRunning = false;
    }
  }

  function countPass() {
    var n = 0;
    Object.keys(state.checks).forEach(function (k) {
      if (state.checks[k] && state.checks[k].ok === true) n++;
    });
    return n;
  }

  window.__dmProbeState = state;
  window.__dmRunSelfCheck = runAll;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      var btn = document.getElementById('rerun');
      if (btn) btn.addEventListener('click', function () { runAll(); });
      setTimeout(runAll, 50);
    });
  } else {
    var btn2 = document.getElementById('rerun');
    if (btn2) btn2.addEventListener('click', function () { runAll(); });
    setTimeout(runAll, 50);
  }
})();
