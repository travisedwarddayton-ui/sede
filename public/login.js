/* Sede — cert-login screen. Streams progress via fetch + ReadableStream
   (SSE protocol parsed manually so we get tighter control than EventSource). */

(function () {
  const form        = document.getElementById('cert-form');
  const fileInput   = document.getElementById('cert-file');
  const dropZone    = document.getElementById('cert-drop');
  const dropTitle   = document.getElementById('cert-drop-title');
  const dropSub     = document.getElementById('cert-drop-sub');
  const pwInput     = document.getElementById('cert-pw');
  const submit      = document.getElementById('cert-submit');
  const banner      = document.getElementById('error-banner');
  const progress    = document.getElementById('cert-progress');

  // ── If already authenticated, skip the form ────────────────────────────────
  fetch('/auth/cert/status', { credentials: 'same-origin' })
    .then((r) => r.json())
    .then((s) => { if (s.authenticated) location.href = '/dashboard.html'; })
    .catch(() => {});

  // ── File selection ────────────────────────────────────────────────────────
  function setFileLabel(name) {
    if (!name) {
      dropTitle.innerHTML = 'Drop your <code>.p12</code> or <code>.pfx</code> here';
      dropSub.textContent  = 'or click to choose a file';
      submit.disabled      = true;
      return;
    }
    dropTitle.textContent = name;
    dropSub.textContent   = 'click to choose a different file';
    submit.disabled       = false;
  }

  /**
   * FNMT and idCAT export cert filenames typically contain the holder's
   * NIF/NIE (e.g. "X0000000T.p12"). For many users that same NIF is the
   * cert passphrase. We POST the filename through a server-side LangGraph
   * that extracts + checksum-validates the ID, then pre-fill the field.
   * If the user's passphrase is different, they overwrite.
   */
  async function autoPopulatePassphrase(filename) {
    if (!filename) return;
    // Don't clobber a passphrase the user has already typed.
    if (pwInput.value && pwInput.value.length > 0) return;
    try {
      const r = await fetch('/auth/cert/passphrase-hint', {
        method:      'POST',
        headers:     { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body:        JSON.stringify({ filename }),
      });
      if (!r.ok) return;
      const data = await r.json();
      if (data && data.nif) {
        pwInput.value = data.nif;
        pwInput.dispatchEvent(new Event('input'));
        // Light visual hint so the user knows it was auto-filled.
        pwInput.setAttribute('data-autofilled', 'nif');
      }
    } catch { /* fail open — manual entry still works */ }
  }

  function onFileSelected(file) {
    setFileLabel(file ? file.name : null);
    if (file) autoPopulatePassphrase(file.name);
  }

  fileInput.addEventListener('change', () => {
    onFileSelected(fileInput.files && fileInput.files[0] ? fileInput.files[0] : null);
  });

  ['dragenter', 'dragover'].forEach((evt) =>
    dropZone.addEventListener(evt, (e) => { e.preventDefault(); dropZone.classList.add('dragging'); }));
  ['dragleave', 'drop'].forEach((evt) =>
    dropZone.addEventListener(evt, (e) => { e.preventDefault(); dropZone.classList.remove('dragging'); }));
  dropZone.addEventListener('drop', (e) => {
    const files = e.dataTransfer && e.dataTransfer.files;
    if (files && files.length > 0) {
      fileInput.files = files;
      onFileSelected(files[0]);
    }
  });

  // ── URL-banner for stale errors ───────────────────────────────────────────
  const urlErr = new URLSearchParams(location.search).get('error');
  if (urlErr) showError(decodeURIComponent(urlErr));

  function showError(msg) {
    banner.textContent   = msg;
    banner.style.display = 'block';
  }
  function clearError() { banner.style.display = 'none'; }

  // ── Submit ────────────────────────────────────────────────────────────────
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    clearError();
    if (!fileInput.files || fileInput.files.length === 0) {
      showError('Choose a .p12 or .pfx file first.');
      return;
    }
    submit.disabled    = true;
    submit.textContent = 'Signing in…';
    progress.hidden    = false;
    resetProgress();

    const fd = new FormData();
    fd.append('p12',        fileInput.files[0]);
    fd.append('passphrase', pwInput.value);

    let resp;
    try {
      resp = await fetch('/auth/cert', {
        method:      'POST',
        credentials: 'same-origin',
        body:        fd,
      });
    } catch (err) {
      showError(`Network error: ${err.message || err}`);
      submit.disabled    = false;
      submit.textContent = 'Sign in';
      return;
    }
    if (!resp.ok || !resp.body) {
      showError(`Server returned HTTP ${resp.status}`);
      submit.disabled    = false;
      submit.textContent = 'Sign in';
      return;
    }

    const reader = resp.body.getReader();
    const dec    = new TextDecoder();
    let buf      = '';
    let finalResult = null;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      // SSE frames are "event: X\ndata: {...}\n\n"
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const lines = frame.split('\n');
        let evType = 'message', data = '';
        for (const line of lines) {
          if (line.startsWith('event:')) evType = line.slice(6).trim();
          else if (line.startsWith('data:'))  data    = line.slice(5).trim();
        }
        if (!data) continue;
        let parsed;
        try { parsed = JSON.parse(data); } catch { continue; }
        if (evType === 'event')  applyEvent(parsed);
        if (evType === 'result') finalResult = parsed;
        if (evType === 'fatal') {
          showError(parsed.message || 'Login failed.');
          submit.disabled    = false;
          submit.textContent = 'Sign in';
          progress.hidden    = true;
          return;
        }
      }
    }

    if (finalResult && finalResult.ok) {
      // The graph succeeded, but "succeeded" only means the SERVER has a
      // session. If this browser did not keep the cookie, redirecting sends
      // the user to /dashboard.html, requireAuth bounces them back here, and
      // they see an infinite loop with no explanation — which is exactly the
      // bug that cost us a day. Confirm the session actually round-trips from
      // THIS browser before navigating, and if it does not, say so plainly.
      submit.textContent = 'Verifying session…';
      let confirmed = false;
      try {
        const check = await fetch('/auth/cert/status', {
          credentials: 'same-origin',
          cache:       'no-store',
        });
        confirmed = check.ok && (await check.json()).authenticated === true;
      } catch { /* treat as unconfirmed */ }

      if (confirmed) {
        submit.textContent = 'Signed in. Redirecting…';
        location.href = '/dashboard.html';
        return;
      }

      showError(
        'Your certificate was accepted, but this browser did not keep the session cookie, '
        + 'so signing in cannot complete. This is a browser setting, not a problem with your '
        + 'certificate. Check that cookies are allowed for this site, turn off Private '
        + 'Browsing or any content blocker for it, then try again.',
      );
      progress.hidden    = true;
      submit.disabled    = false;
      submit.textContent = 'Sign in';
      return;
    }
    // Non-ok result: surface the failing node's message if any.
    const failed = finalResult && finalResult.failedAt;
    const failEvt = finalResult && finalResult.events &&
      finalResult.events.find((e) => e.node === failed && e.status === 'error');
    showError(failEvt ? failEvt.message : 'Login failed. Check your certificate and passphrase.');
    submit.disabled    = false;
    submit.textContent = 'Sign in';
  });

  // ── Progress list state ───────────────────────────────────────────────────
  function resetProgress() {
    progress.querySelectorAll('li').forEach((li) => {
      li.className = '';
      li.querySelector('.msg').textContent = '';
    });
  }

  function applyEvent(ev) {
    const li = progress.querySelector(`li[data-node="${ev.node}"]`);
    if (!li) return;
    li.classList.remove('ok', 'error', 'warning', 'pending');
    li.classList.add(ev.status === 'ok' ? 'ok' :
                     ev.status === 'error' ? 'error' :
                     ev.status === 'warning' ? 'warning' : 'pending');
    li.querySelector('.msg').textContent = ev.message || '';
  }
})();
