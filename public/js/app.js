/* ============================================================================
   Drive Uyee — Frontend Application
   ----------------------------------------------------------------------------
   Modern minimalis UI logic. Works with index.html + css/nexus.css (built from src/input.css).
   Aligned with server.js API endpoints.
   ========================================================================== */

(function () {
'use strict';

/* ─────────────────────────────────────────────────────────────
   STATE
   ───────────────────────────────────────────────────────────── */
var state = {
  loggedIn: false,
  setupNeeded: false,
  authId: null,
  files: [],
  filteredFiles: [],
  selectedIds: new Set(),
  duplicates: null,
  duplicateOnly: false,
  duplicateScanned: false,
  activeCategory: 'all',
  searchQuery: '',
  sortBy: 'newest',
  sizeFilter: 'all',
  extensionFilter: '',
  layout: localStorage.getItem('drive-layout') || 'grid',
  theme: localStorage.getItem('drive-theme') || (document.documentElement.classList.contains('dark') ? 'dark' : 'light'),
  connectionState: 'connected',
  isBulkMode: false,
  lightboxIndex: -1,
  lightboxList: [],
  visibleCount: 48,
  sentinel: null,
  renderToken: 0,
  uploads: [],
  contextFile: null,
  logs: [],
  tempmailAddress: null,
  tempmailMessages: [],
  tempmailPoll: null,
};

/* ─────────────────────────────────────────────────────────────
   UTILITIES
   ───────────────────────────────────────────────────────────── */
function $(id) { return document.getElementById(id); }
function $$(sel, ctx) { return Array.prototype.slice.call((ctx || document).querySelectorAll(sel)); }

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  var units = ['B', 'KB', 'MB', 'GB', 'TB'];
  var i = Math.floor(Math.log(bytes) / Math.log(1024));
  if (i >= units.length) i = units.length - 1;
  return (bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1) + ' ' + units[i];
}

function formatDate(ts) {
  if (!ts) return '-';
  var d = new Date(ts);
  if (isNaN(d.getTime())) return '-';
  var now = new Date();
  var diff = (now - d) / 1000;
  if (diff < 60) return 'Baru saja';
  if (diff < 3600) return Math.floor(diff / 60) + ' menit lalu';
  if (diff < 86400) return Math.floor(diff / 3600) + ' jam lalu';
  if (diff < 2592000) return Math.floor(diff / 86400) + ' hari lalu';
  return d.toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' });
}

function getFileExt(name) {
  var parts = (name || '').split('.');
  return parts.length > 1 ? parts.pop().toLowerCase() : '';
}

function getFileCategory(file) {
  if (file.category === 'folder') return 'folder';
  var ext = getFileExt(file.filename || file.name || '');
  var mime = file.mime_type || '';
  // MIME diperiksa lebih dulu: sebagian berkas tidak punya ekstensi sama sekali,
  // dan menebak dari nama saja akan menaruh foto ke dalam Dokumen.
  if (mime.indexOf('image/') === 0) return 'image';
  if (mime.indexOf('video/') === 0) return 'video';
  if (mime.indexOf('audio/') === 0) return 'audio';
  if (['jpg','jpeg','png','gif','webp','svg','bmp','ico','tiff','tif','heic','heif','avif'].indexOf(ext) >= 0) return 'image';
  if (['mp4','mkv','avi','mov','webm','flv','wmv','m4v','mpg','mpeg','3gp','ts'].indexOf(ext) >= 0) return 'video';
  if (['mp3','wav','flac','aac','ogg','m4a','opus'].indexOf(ext) >= 0) return 'audio';
  return 'document';
}

// Whether to point an <img> at /api/thumb for this row.
//
// `telegram_thumb_id` only gets written once a thumbnail has already been
// cached, so gating on it alone meant nothing synced from the channel ever
// showed a preview — every one of those rows carries null and the grid was a
// wall of grey generic icons. The endpoint builds a thumbnail on demand (native
// Telegram thumb first, Sharp on the original as a fallback) and answers 404
// when it truly cannot, so asking for one is safe: `loading="lazy"` keeps it to
// the cards actually on screen, and every <img> below has an onerror that swaps
// the file-type icon back in.
// PDFs are worth asking for too: Telegram attaches a rendered first-page thumb
// to the document itself, so the endpoint answers from `.thumbs` without ever
// touching the original. Everything else stays on its icon — a 404 per card is
// cheap but not free, and the negative cache only helps after the first miss.
function shouldTryThumb(file, cat) {
  // Telegram documents of every kind can carry a native thumbnail. Request it
  // lazily and fall back to a file-type tile when the message has no thumbnail.
  return cat !== 'folder' && !!file.file_key && !!file.telegram_media_id;
}

// Builds a thumbnail cell: the <img>, with the file-type icon sitting beside it
// as a real element that the error handler reveals.
//
// It used to inline getFileIconSvg() into the onerror attribute itself. That
// could never have worked — the SVG that function returns is full of double
// quotes (class="w-8 h-8", viewBox="0 0 24 24") and the attribute was
// double-quoted too, so the browser ended the handler at the first inner quote
// and scattered the remainder of the SVG across the tag as stray attributes. A
// thumbnail that 404'd left an empty box. Swapping the `hidden` class between
// two siblings keeps the handler free of quote characters altogether.
//
// The fallback carries `hidden flex` on purpose: .hidden is emitted after .flex
// in the generated utilities, so it wins until the class is removed and the
// element then lays out as a centred flex box. Same idiom as the forms in
// index.html.
function handleThumbError(img) {
  if (!img.dataset.retried) {
    img.dataset.retried = '1';
    setTimeout(function () {
      img.src = img.src.split('?')[0] + '?r=' + Date.now();
    }, 1500);
    return;
  }
  img.classList.add('hidden');
  if (img.parentElement) {
    img.parentElement.classList.remove('is-loading');
    if (img.nextElementSibling) img.nextElementSibling.classList.remove('hidden');
  }
}

function thumbCell(file, cat, ext, wrapClass, iconColor) {
  var fallback = '<div class="thumb-fallback hidden flex w-full h-full flex-col items-center justify-center gap-1" style="color:' + iconColor + '">' +
    getFileIconSvg(cat, ext) + (ext ? '<span class="thumb-ext">' + escapeHtml(ext.slice(0, 6).toUpperCase()) + '</span>' : '') + '</div>';

  if (!shouldTryThumb(file, cat)) {
    return '<div class="' + wrapClass + ' thumb-tile" style="color:' + iconColor + '"><div class="thumb-fallback flex w-full h-full flex-col items-center justify-center gap-1">' +
      getFileIconSvg(cat, ext) + (ext ? '<span class="thumb-ext">' + escapeHtml(ext.slice(0, 6).toUpperCase()) + '</span>' : '') + '</div></div>';
  }

  return '<div class="' + wrapClass + ' thumb-tile is-loading">' +
    '<div class="thumb-skeleton" aria-hidden="true"></div>' +
    '<img src="/api/thumb/' + encodeURIComponent(file.file_key) + '" class="thumb-image w-full h-full object-cover" alt="" loading="lazy" decoding="async" fetchpriority="low"' +
    " onload=\"this.parentElement.classList.remove('is-loading')\" onerror=\"window._driveThumbErr(this)\">" +
    fallback +
    '</div>';
}

window._driveThumbErr = handleThumbError;

var extColors = {
  pdf: '#d93025', doc: '#1a73e8', docx: '#1a73e8', xls: '#1e8e3e', xlsx: '#1e8e3e',
  ppt: '#f9ab00', pptx: '#f9ab00', zip: '#f9ab00', rar: '#f9ab00', '7z': '#f9ab00',
  txt: '#5f6368', md: '#5f6368', json: '#5f6368', js: '#f9ab00', ts: '#1a73e8',
  apk: '#1e8e3e', exe: '#d93025', dmg: '#5f6368', iso: '#5f6368',
};

function getExtColor(ext) { return extColors[ext] || '#5f6368'; }

function escapeHtml(s) {
  if (!s) return '';
  return String(s).replace(/[&<>"']/g, function (c) {
    return { '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c];
  });
}

function showToast(msg, kind) {
  var t = $('toast');
  if (!t) return;
  $('toast-msg').textContent = msg;
  var dot = $('toast-dot');
  if (dot) {
    dot.style.backgroundColor = kind === 'error' ? 'rgb(var(--c-danger))'
      : kind === 'success' ? 'rgb(var(--c-success))'
      : 'rgb(var(--c-accent))';
  }
  t.classList.remove('hidden');
  clearTimeout(t._timer);
  t._timer = setTimeout(function () { t.classList.add('hidden'); }, kind === 'error' ? 6000 : 3500);
}

function showConfirm(message, onConfirm, title) {
  var modal = $('confirm-modal');
  if (!modal) return;
  $('confirm-title').textContent = title || 'Konfirmasi';
  $('confirm-message').textContent = message;
  modal.classList.remove('hidden');

  var okBtn = $('confirm-btn-ok');
  var cancelBtn = $('confirm-btn-cancel');
  var closeBtn = $('confirm-close');

  function cleanup() {
    modal.classList.add('hidden');
    okBtn.removeEventListener('click', handleOk);
    cancelBtn.removeEventListener('click', handleClose);
    closeBtn.removeEventListener('click', handleClose);
  }
  function handleOk() { cleanup(); if (onConfirm) onConfirm(); }
  function handleClose() { cleanup(); }

  okBtn.addEventListener('click', handleOk);
  cancelBtn.addEventListener('click', handleClose);
  closeBtn.addEventListener('click', handleClose);
}

/* ─────────────────────────────────────────────────────────────
   API
   ───────────────────────────────────────────────────────────── */
function api(path, opts) {
  opts = opts || {};
  if (opts.body && typeof opts.body === 'object' && !(opts.body instanceof FormData)) {
    opts.headers = opts.headers || {};
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(opts.body);
  }
  return fetch(path, opts).then(function (res) {
    if (res.status === 401) { handleAuthRequired(); throw new Error('Unauthorized'); }
    return res.json().catch(function () { return {}; }).then(function (data) {
      if (!res.ok) throw Object.assign(new Error(data.error || 'Request failed'), { data: data, status: res.status });
      return data;
    });
  });
}

function handleAuthRequired() {
  // A 401 means the drive session is missing or expired. Every wizard endpoint
  // sits behind that same session, so showing the wizard again here would just
  // reproduce the failure that got us here — the password gate is the only
  // screen that can actually make progress.
  state.loggedIn = false;
  showLoginGate();
}

/* ─────────────────────────────────────────────────────────────
   AUTH
   ───────────────────────────────────────────────────────────── */
function showLoginGate() {
  $('login-gate').classList.remove('hidden');
  $('app-dashboard').classList.add('hidden');
  $('setup-wizard').classList.add('hidden');
  setTimeout(function () { var p = $('login-password'); if (p) p.focus(); }, 100);
}

function showSetupWizard() {
  $('setup-wizard').classList.remove('hidden');
  $('login-gate').classList.add('hidden');
  $('app-dashboard').classList.add('hidden');
  setWizardStep(1);
  applyServerCredentials();
}

/* The wizard opens with both API boxes already filled from what the server has
   stored: the ID verbatim, the Hash masked (bullets plus the last four — the real
   value never leaves the server). Leaving them untouched is the normal path and
   handleSendCode then sends neither field, so the server uses its own copy, which
   survives logout and restarts. Typing over one is what replaces it.

   This reads /api/settings rather than /api/settings/status because the status
   endpoint is deliberately unauthenticated (the gate needs it before login) and
   must not carry credential material. The wizard only ever renders after the
   password gate — see init() — so the authenticated endpoint is available here. */
function applyServerCredentials() {
  // Credentials are fully handled on the server
}

function setWizardStep(step) {
  var items = document.querySelectorAll('#setup-wizard .step-item');
  Array.prototype.forEach.call(items, function (el) {
    var n = parseInt(el.dataset.step, 10);
    el.classList.toggle('active', n === step);
    el.classList.toggle('done', n < step);
  });
}

function showDashboard() {
  $('app-dashboard').classList.remove('hidden');
  $('login-gate').classList.add('hidden');
  $('setup-wizard').classList.add('hidden');
}

function handleLogin(e) {
  e.preventDefault();
  var password = $('login-password').value;
  var btn = e.target.querySelector('button[type="submit"]');
  var spin = btn.querySelector('.spin');
  var span = btn.querySelector('span');
  span.textContent = 'Memproses...';
  spin.classList.remove('hidden');

      api('/api/auth/login', { method: 'POST', body: { password: password } })
        .then(function () {
          return api('/api/settings/status').catch(function () { return { configured: false }; });
        })
        .then(function (s) {
          state.loggedIn = true;
          $('login-error').classList.add('hidden');
          $('login-password').value = '';
          if (!s || !s.configured) {
            state.setupNeeded = true;
            showSetupWizard();
            return;
          }
          state.setupNeeded = false;
          showDashboard();
          loadFiles();
          checkConnection();
        })
    .catch(function (err) {
      var errEl = $('login-error');
      errEl.textContent = err.data && err.data.error ? err.data.error : 'Password salah';
      errEl.classList.remove('hidden');
    })
    .finally(function () {
      span.textContent = 'Masuk';
      spin.classList.add('hidden');
    });
}

/* ─────────────────────────────────────────────────────────────
   SETUP WIZARD (Step 1: Send Code, Step 2: Sign In)
   ───────────────────────────────────────────────────────────── */
function handleSendCode(e) {
  e.preventDefault();
  var phone = $('phone-number').value.trim();
  var errEl = $('step1-error');
  var btn = $('btn-send-otp');
  var spin = btn.querySelector('.spin');
  var span = btn.querySelector('span');

  errEl.classList.add('hidden');
  span.textContent = 'Mengirim...';
  spin.classList.remove('hidden');

  // API credentials are fully managed on the server side
  var body = { phone: phone };

  api('/api/auth/send-code', { method: 'POST', body: body })
    .then(function (data) {
      state.authId = data.authId;
      $('field-2fa').classList.add('hidden');
      $('setup-form-step1').classList.add('hidden');
      $('setup-form-step2').classList.remove('hidden');
      setWizardStep(2);
      setTimeout(function () { var p = $('otp-code'); if (p) p.focus(); }, 100);
    })
    .catch(function (err) {
      errEl.textContent = err.data && err.data.error ? err.data.error : 'Gagal mengirim kode OTP';
      errEl.classList.remove('hidden');
    })
    .finally(function () {
      span.textContent = 'Kirim Kode OTP';
      spin.classList.add('hidden');
    });
}

function handleSignIn(e) {
  e.preventDefault();
  var code = $('otp-code').value.trim();
  var password2fa = $('password-2fa').value;
  var errEl = $('step2-error');
  var successEl = $('step2-success');
  var btn = $('btn-verify-otp');
  var spin = btn.querySelector('.spin');
  var span = btn.querySelector('span');

  errEl.classList.add('hidden');
  successEl.classList.add('hidden');
  span.textContent = 'Memverifikasi...';
  spin.classList.remove('hidden');

  var body = { authId: state.authId, code: code };
  if (password2fa) body.password = password2fa;

  api('/api/auth/sign-in', { method: 'POST', body: body })
    .then(function (data) {
      if (data.requires2FA) {
        $('field-2fa').classList.remove('hidden');
        errEl.textContent = data.error || 'Akun dilindungi 2FA. Masukkan password 2FA.';
        errEl.classList.remove('hidden');
        var pw = $('password-2fa'); if (pw) pw.focus();
        return;
      }
      successEl.textContent = 'Login berhasil! Drive siap digunakan.';
      successEl.classList.remove('hidden');
      setTimeout(function () {
        state.setupNeeded = false;
        state.loggedIn = true;
        showDashboard();
        loadFiles();
        checkConnection();
      }, 1000);
    })
    .catch(function (err) {
      errEl.textContent = err.data && err.data.error ? err.data.error : 'Verifikasi gagal';
      errEl.classList.remove('hidden');
    })
    .finally(function () {
      span.textContent = 'Masuk';
      spin.classList.add('hidden');
    });
}

/* ─────────────────────────────────────────────────────────────
   FILES
   ───────────────────────────────────────────────────────────── */
var FILES_CACHE_KEY = 'drive-cached-files-v1';

function getCachedFiles() {
  try {
    var raw = localStorage.getItem(FILES_CACHE_KEY);
    if (!raw) return null;
    var parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch (e) {
    return null;
  }
}

function setCachedFiles(files) {
  try {
    localStorage.setItem(FILES_CACHE_KEY, JSON.stringify(files));
  } catch (e) {}
}

function loadFiles() {
  var cached = getCachedFiles();
  if (cached && cached.length > 0 && state.files.length === 0) {
    state.files = cached;
    applyFilters();
    updateStorageInfo();
    // Do not show full-screen loading spinner if cached data is already rendered
    $('files-loading').classList.add('hidden');
  } else if (state.files.length === 0) {
    $('files-loading').classList.remove('hidden');
  }

  api('/api/files')
    .then(function (data) {
      // GET /api/files responds with a bare JSON array (server.js: res.json(
      // groupSplitFiles(...))), never an envelope. Reading data.files here gave
      // undefined on every single call, so state.files fell through to [] and
      // the drive rendered its empty state no matter how many rows the
      // database held — which is why a completed sync and a finished upload
      // both looked like they had done nothing. The array branch is the live
      // one; the envelope branch is kept only so a future wrapped response
      // does not silently blank the grid again.
      state.files = Array.isArray(data) ? data : (data && data.files) || [];
      setCachedFiles(state.files);
      applyFilters();
      updateStorageInfo();
    })
    .catch(function (err) {
      if (err.data && err.data.configured === false) {
        state.setupNeeded = true;
        showSetupWizard();
        return;
      }
      if (err.message !== 'Unauthorized') showToast('Gagal memuat berkas: ' + (err.message || ''));
    })
    .finally(function () {
      $('files-loading').classList.add('hidden');
    });
}

function applyFilters() {
  var files = state.files.slice();

  // Category filter
  if (state.activeCategory === 'logs') {
    showLogsView();
    return;
  }
  // A file refresh can land while the operator is looking at another panel
  // (the upload flow reloads the list on completion). Re-rendering the grid
  // then would yank the panel away, so leave whichever one is showing alone.
  if (state.activeCategory === 'tempmail') {
    showTempmailView();
    return;
  }
  if (state.activeCategory !== 'all') {
    files = files.filter(function (f) { return getFileCategory(f) === state.activeCategory; });
  }

  // Search
  if (state.searchQuery) {
    var q = state.searchQuery.toLowerCase();
    files = files.filter(function (f) { return (f.filename || f.name || '').toLowerCase().indexOf(q) >= 0; });
  }

  // Size filter
  if (state.sizeFilter !== 'all') {
    files = files.filter(function (f) {
      var sz = f.total_size || f.size || 0;
      if (state.sizeFilter === 'small') return sz < 10 * 1024 * 1024;
      if (state.sizeFilter === 'medium') return sz >= 10 * 1024 * 1024 && sz < 100 * 1024 * 1024;
      if (state.sizeFilter === 'large') return sz >= 100 * 1024 * 1024;
      return true;
    });
  }

  // Extension filter
  if (state.extensionFilter) {
    var exts = state.extensionFilter.split(',').map(function (s) { return s.trim().toLowerCase().replace(/^\./, ''); }).filter(Boolean);
    if (exts.length) {
      files = files.filter(function (f) { return exts.indexOf(getFileExt(f.filename || f.name)) >= 0; });
    }
  }

  // Content-duplicate view, independent of filename.
  if (state.duplicateOnly && state.duplicates) {
    var dupKeys = {};
    state.duplicates.groups.forEach(function (g) {
      g.forEach(function (f) { dupKeys[f.file_key] = true; });
    });
    files = files.filter(function (f) { return !!dupKeys[f.file_key]; });
  }

  // Sort
  switch (state.sortBy) {
    case 'newest': files.sort(function (a, b) { return new Date(b.uploaded_at || 0) - new Date(a.uploaded_at || 0); }); break;
    case 'oldest': files.sort(function (a, b) { return new Date(a.uploaded_at || 0) - new Date(b.uploaded_at || 0); }); break;
    case 'largest': files.sort(function (a, b) { return (b.total_size || 0) - (a.total_size || 0); }); break;
    case 'smallest': files.sort(function (a, b) { return (a.total_size || 0) - (b.total_size || 0); }); break;
    case 'name-asc': files.sort(function (a, b) { return (a.filename || '').localeCompare(b.filename || ''); }); break;
    case 'name-desc': files.sort(function (a, b) { return (b.filename || '').localeCompare(a.filename || ''); }); break;
  }

  state.filteredFiles = files;
  state.visibleCount = 48;
  renderFiles();
}

function renderFiles() {
  var container = $('files-container');
  var empty = $('empty-state');
  var logsContainer = $('logs-container');
  var tempmailContainer = $('tempmail-container');

  logsContainer.classList.add('hidden');
  if (tempmailContainer) tempmailContainer.classList.add('hidden');
  container.classList.remove('hidden');
  container.innerHTML = '';
  if (state.sentinel && state.sentinel.parentNode) state.sentinel.parentNode.removeChild(state.sentinel);
  state.sentinel = null;
  var renderToken = ++state.renderToken;
  container.className = state.layout === 'grid'
    // Dua kolom di HP terkecil, lalu bertambah seiring lebar layar. Batasnya
    // ditulis eksplisit supaya tidak bergantung pada urutan kelas Tailwind yang
    // kebetulan dihasilkan — itu yang dulu membuat kolom desktop muncul di HP.
    ? 'grid gap-2 sm:gap-3 grid-cols-2 min-[430px]:grid-cols-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6'
    : 'flex flex-col gap-1';

  var countEl = $('file-count-badge');
  if (countEl) {
    var shown = state.filteredFiles.length;
    var total = state.files.length;
    countEl.textContent = shown === total
      ? shown + ' berkas'
      : shown + ' dari ' + total + ' berkas';
  }

  if (state.filteredFiles.length === 0) {
    empty.classList.remove('hidden');
    container.classList.add('hidden');
    return;
  }
  empty.classList.add('hidden');

  if (state.layout === 'grid') renderGrid(container, renderToken);
  else renderList(container, renderToken);
}

var FILE_PAGE_SIZE = 48;

// Render the first page, then append more as the user approaches the bottom.
// Building 500 cards up front made the grid slow long before the thumbnails
// had a chance to lazy-load; the file list is still kept whole for search,
// lightbox navigation and selection.
function renderInBatches(files, container, token, renderItem) {
  var shown = Math.min(state.visibleCount || FILE_PAGE_SIZE, files.length);
  var index = 0;
  function appendBatch() {
    if (token !== state.renderToken || !container.isConnected) return;
    var fragment = document.createDocumentFragment();
    var end = Math.min(index + FILE_PAGE_SIZE, shown);
    while (index < end) {
      var el = renderItem(files[index++]);
      el.classList.add('rise-in');
      el.style.animationDelay = Math.min(index % 16, 15) * 30 + 'ms';
      fragment.appendChild(el);
    }
    container.appendChild(fragment);
    if (index < shown) requestAnimationFrame(appendBatch);
  }
  appendBatch();
  if (shown < files.length) attachLoadSentinel(files, container, token, renderItem, shown);
}

function attachLoadSentinel(files, container, token, renderItem, shown) {
  var sentinel = document.createElement('div');
  sentinel.className = 'file-sentinel flex items-center justify-center py-6 text-xs text-textGray';
  sentinel.textContent = 'Muat lebih banyak…';
  if (container.parentNode) container.parentNode.insertBefore(sentinel, container.nextSibling);
  state.sentinel = sentinel;

  if (typeof IntersectionObserver !== 'function') {
    sentinel.textContent = 'Tampilkan ' + (files.length - shown) + ' berkas lagi';
    sentinel.style.cursor = 'pointer';
    sentinel.onclick = function () {
      var next = Math.min(shown + FILE_PAGE_SIZE, files.length);
      var frag = document.createDocumentFragment();
      for (var i = shown; i < next; i++) {
        var el = renderItem(files[i]);
        el.classList.add('rise-in');
        el.style.animationDelay = Math.min((i - shown) % 16, 15) * 30 + 'ms';
        frag.appendChild(el);
      }
      container.appendChild(frag);
      state.visibleCount = next;
      sentinel.remove();
      if (next < files.length) attachLoadSentinel(files, container, token, renderItem, next);
    };
    return;
  }

  var observer = new IntersectionObserver(function (entries) {
    if (!entries[0].isIntersecting || token !== state.renderToken) return;
    observer.disconnect();
    var next = Math.min(shown + FILE_PAGE_SIZE, files.length);
    var frag = document.createDocumentFragment();
    for (var i = shown; i < next; i++) frag.appendChild(renderItem(files[i]));
    container.appendChild(frag);
    state.visibleCount = next;
    if (next < files.length) attachLoadSentinel(files, container, token, renderItem, next);
    else sentinel.remove();
  }, { rootMargin: '600px 0px' });
  observer.observe(sentinel);
}

function selectBoxHtml(file, isSelected, floating) {
  var key = escapeHtml(file.file_key || '');
  var label = escapeHtml(file.filename || file.name || 'berkas');
  return '<button type="button" class="sel-box' + (floating ? ' sel-float' : '') + (isSelected ? ' selected' : '') +
    '" data-key="' + key + '" aria-label="Pilih ' + label + '">' +
    (isSelected ? '<svg viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"/></svg>' : '') +
    '</button>';
}

function bindSelectBox(el, file) {
  var box = el.querySelector('.sel-box');
  if (!box) return;
  box.addEventListener('click', function (e) {
    e.preventDefault();
    e.stopPropagation();
    if (!state.isBulkMode) state.isBulkMode = true;
    toggleSelect(file.file_key);
  });
}

function renderGrid(container, token) {
  renderInBatches(state.filteredFiles, container, token, function (file) {
    var card = document.createElement('div');
    card.className = 'card p-3 flex flex-col gap-2 group relative cursor-pointer hover:shadow-md transition-all duration-200 hover:-translate-y-0.5 border border-cloud';
    card.dataset.fileKey = file.file_key;

    var isSelected = state.selectedIds.has(file.file_key);
    if (isSelected) {
      card.style.borderColor = 'rgb(var(--c-accent))';
      card.style.boxShadow = '0 0 0 3px rgb(var(--c-accent) / 0.18)';
    }

    var cat = getFileCategory(file);
    var ext = getFileExt(file.filename || file.name || '');
    var iconColor = cat === 'image' ? '#1e8e3e' : cat === 'video' ? '#d93025' : cat === 'audio' ? '#a142f4' : getExtColor(ext);
    var iconHtml = thumbCell(
      file, cat, ext,
      'aspect-square rounded-control overflow-hidden bg-paper border border-cloud flex items-center justify-center relative shadow-inner',
      iconColor
    );

    // Selection is available without entering a hidden mode first.
    var checkboxHtml = selectBoxHtml(file, isSelected, true);

    var name = escapeHtml(file.filename || file.name || 'Unnamed');
    var size = formatBytes(file.total_size || file.size);
    var date = formatDate(file.uploaded_at);

    card.innerHTML =
      checkboxHtml +
      iconHtml +
      '<div class="min-w-0 pt-0.5">' +
      '<p class="text-xs font-semibold truncate group-hover:text-primary transition-colors" title="' + name + '">' + name + '</p>' +
      '</div>' +
      '<div class="flex items-center justify-between text-[11px] text-textGray font-mono">' +
      '<span>' + size + '</span>' +
      '<span>' + date + '</span>' +
      '</div>';

    bindSelectBox(card, file);
    card.addEventListener('click', function (e) {
      e.preventDefault();
      if (state.isBulkMode) toggleSelect(file.file_key);
      else openLightboxByFile(file);
    });
    card.addEventListener('contextmenu', function (e) {
      e.preventDefault();
      showContextMenu(e, file);
    });

    return card;
  });
}

function renderList(container, token) {
  renderInBatches(state.filteredFiles, container, token, function (file) {
    var row = document.createElement('div');
    row.className = 'flex items-center gap-3 p-3 rounded-control hover:bg-paper cursor-pointer transition-all border border-transparent hover:border-cloud group';
    row.dataset.fileKey = file.file_key;

    var isSelected = state.selectedIds.has(file.file_key);
    if (isSelected) {
      row.style.background = 'rgb(var(--c-accent) / 0.08)';
      row.style.borderLeft = '3px solid rgb(var(--c-accent))';
    }

    var cat = getFileCategory(file);
    var ext = getFileExt(file.filename || file.name || '');
    var iconColor = cat === 'image' ? '#1e8e3e' : cat === 'video' ? '#d93025' : cat === 'audio' ? '#a142f4' : getExtColor(ext);

    var checkboxHtml = selectBoxHtml(file, isSelected, false);

    var iconHtml = thumbCell(
      file, cat, ext,
      'w-11 h-11 rounded-control overflow-hidden bg-paper border border-cloud shrink-0 flex items-center justify-center shadow-xs',
      iconColor
    );

    var name = escapeHtml(file.filename || file.name || 'Unnamed');
    var size = formatBytes(file.total_size || file.size);
    var date = formatDate(file.uploaded_at);

    row.innerHTML =
      checkboxHtml +
      iconHtml +
      '<div class="flex-1 min-w-0">' +
      '<p class="text-sm font-semibold truncate group-hover:text-primary transition-colors" title="' + name + '">' + name + '</p>' +
      '<p class="text-[11px] text-textGray font-mono">' + date + '</p>' +
      '</div>' +
      '<span class="text-xs font-semibold text-textGray font-mono shrink-0 px-2 py-1 rounded bg-paper border border-cloud">' + size + '</span>' +
      '<button class="btn-icon opacity-0 group-hover:opacity-100 transition shrink-0" style="width:2rem;height:2rem">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="w-4 h-4"><circle cx="12" cy="12" r="1"/><circle cx="12" cy="5" r="1"/><circle cx="12" cy="19" r="1"/></svg>' +
      '</button>';

    bindSelectBox(row, file);
    row.addEventListener('click', function (e) {
      e.preventDefault();
      if (state.isBulkMode) toggleSelect(file.file_key);
      else openLightboxByFile(file);
    });
    row.addEventListener('contextmenu', function (e) {
      e.preventDefault();
      showContextMenu(e, file);
    });

    return row;
  });
}

function getFileIconSvg(cat, ext) {
  var size = 'w-8 h-8';
  switch (cat) {
    case 'image':
      return '<svg class="' + size + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>';
    case 'video':
      return '<svg class="' + size + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2"/></svg>';
    case 'audio':
      return '<svg class="' + size + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>';
    case 'folder':
      return '<svg class="' + size + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>';
    default:
      return '<svg class="' + size + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>';
  }
}

/* ─────────────────────────────────────────────────────────────
   BULK SELECTION
   ───────────────────────────────────────────────────────────── */
function toggleSelect(fileKey) {
  if (state.selectedIds.has(fileKey)) state.selectedIds.delete(fileKey);
  else state.selectedIds.add(fileKey);
  updateBulkBar();
  applyFilters();
}

function toggleBulkMode() {
  state.isBulkMode = !state.isBulkMode;
  if (!state.isBulkMode) state.selectedIds.clear();
  updateBulkBar();
  applyFilters();
}

function updateBulkBar() {
  var bar = $('bulk-bar');
  var selectBtn = $('btn-select-mode');
  if (selectBtn) selectBtn.classList.toggle('active', state.isBulkMode);
  if (state.isBulkMode && state.selectedIds.size > 0) {
    bar.classList.remove('hidden');
    $('bulk-count').textContent = state.selectedIds.size;
  } else {
    bar.classList.add('hidden');
  }
}

function selectAll() {
  state.filteredFiles.forEach(function (f) { state.selectedIds.add(f.file_key); });
  updateBulkBar();
  applyFilters();
}

function bulkDownload() {
  var keys = Array.from(state.selectedIds);
  if (!keys.length) return;
  showToast('Menyiapkan ZIP untuk ' + keys.length + ' berkas…');
  fetch('/api/download/zip', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ keys: keys }),
  }).then(function (r) {
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.blob();
  }).then(function (blob) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = 'drive-uyee.zip';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
  }).catch(function (err) {
    showToast('Gagal menyiapkan ZIP: ' + err.message, 'error');
  });
}

/* Detect identical bytes under different names. Hashing is done on the server;
   the client only toggles the filtered view and keeps the group metadata. */
function toggleDuplicates() {
  var btn = $('btn-duplicates');
  if (!state.duplicateScanned) {
    showToast('Memindai isi berkas…');
    api('/api/duplicates/scan', { method: 'POST' }).catch(function () {}).finally(function () {
      state.duplicateScanned = true;
      loadDuplicates(true);
    });
    return;
  }
  loadDuplicates(!state.duplicateOnly);
}

function loadDuplicates(activate) {
  api('/api/duplicates').then(function (data) {
    state.duplicates = data;
    state.duplicateOnly = !!activate && data.totalGroups > 0;
    var btn = $('btn-duplicates');
    if (btn) btn.classList.toggle('active', state.duplicateOnly);
    applyFilters();
    if (data.totalGroups === 0) showToast('Tidak ada berkas dengan isi sama.');
    else showToast(data.totalGroups + ' grup duplikat · ' + data.redundantFiles + ' berkas berlebih' +
      (state.duplicateOnly ? ' — menampilkan semuanya.' : ' — klik lagi untuk melihat.'));
  }).catch(function (err) {
    showToast('Gagal memindai duplikat: ' + err.message, 'error');
  });
}

function bulkDelete() {
  var count = state.selectedIds.size;
  showConfirm('Hapus ' + count + ' berkas terpilih? Tindakan ini tidak dapat dibatalkan.', function () {
    var keys = Array.from(state.selectedIds);
    Promise.all(keys.map(function (key) {
      return api('/api/files/' + key, { method: 'DELETE' });
    })).then(function () {
      showToast(count + ' berkas dihapus');
      state.selectedIds.clear();
      state.isBulkMode = false;
      updateBulkBar();
      loadFiles();
    }).catch(function () {
      showToast('Gagal menghapus beberapa berkas');
    });
  }, 'Hapus Berkas');
}

/* ─────────────────────────────────────────────────────────────
   CONTEXT MENU
   ───────────────────────────────────────────────────────────── */
function showContextMenu(e, file) {
  state.contextFile = file;
  var menu = $('ctx-menu');
  menu.classList.remove('hidden');
  menu.style.left = Math.min(e.clientX, window.innerWidth - 200) + 'px';
  menu.style.top = Math.min(e.clientY, window.innerHeight - 150) + 'px';
}

function hideContextMenu() {
  var menu = $('ctx-menu');
  if (menu) menu.classList.add('hidden');
  state.contextFile = null;
}

/* ─────────────────────────────────────────────────────────────
   PREVIEW VIEWER
   ----------------------------------------------------------------
   Two things were wrong with the version this replaces, and both show up as
   "unstable" rather than as an error.

   1. No load generation. Every surface installed an onload/onerror or started a
      fetch and then trusted it. Holding → through twenty photos left twenty
      in-flight loads racing, and whichever finished last won — so the pane
      routinely ended up showing a file you had already navigated past, or a
      spinner that never cleared because the *stale* load was the one that
      hid it. pvToken makes every continuation check that it is still the
      current one before touching the DOM.

   2. It decided what it could show, then acted as though it were right. `mkv`
      and `avi` are category video, so they went to a <video> element that no
      browser can decode, and the result was a black rectangle with controls.
      Now every media surface has an error path that falls through to the
      download plate with a reason, so a failure explains itself.

   Navigation covers the whole filtered list, the way Drive does — the old list
   was pre-filtered to image/video/audio, so arrowing through a mixed folder
   silently skipped everything else.
   ───────────────────────────────────────────────────────────── */

// Text-ish extensions. The server declares all of these text/plain and the
// bounded /api/text route reads only the head of the file, so a log is safe to
// open; PV_TEXT_MAX_BYTES is the second guard, because the *original* still has
// to come down from Telegram in full before the head can be read.
var PV_TEXT_EXTS = [
  'txt','log','md','markdown','csv','tsv','json','xml','yml','yaml','toml',
  'ini','cfg','conf','env','srt','vtt','html','htm','xhtml','css','js','mjs',
  'cjs','jsx','ts','tsx','py','rb','php','java','c','h','cpp','hpp','cs','go',
  'rs','kt','swift','sh','bat','ps1','sql','dockerfile','gitignore','properties'
];
var PV_TEXT_MAX_BYTES = 5 * 1024 * 1024;
// Below this the full image arrives about as fast as its thumbnail, and a small
// original would be shown larger as a placeholder than it is as itself.
var PV_BLUR_MIN_BYTES = 512 * 1024;

// Bumped on every load. A continuation whose token no longer matches has been
// superseded and must not touch the DOM.
var pvToken = 0;
var pvAbort = null;
var pvZoom = 1;
var PV_ZOOM_STEPS = [1, 1.25, 1.5, 2, 3, 4];

var PV_SURFACES = ['lb-img', 'lb-video', 'lb-pdf', 'lb-text-wrap', 'lb-audio-container', 'lb-nopreview'];

function previewKind(file) {
  var ext = getFileExt(file.filename || file.name || '');
  var cat = getFileCategory(file);
  if (ext === 'pdf') return 'pdf';
  if (cat === 'image') return 'image';
  if (cat === 'video') return 'video';
  if (cat === 'audio') return 'audio';
  if (PV_TEXT_EXTS.indexOf(ext) >= 0) {
    return (Number(file.total_size || file.size) || 0) > PV_TEXT_MAX_BYTES ? 'none' : 'text';
  }
  return 'none';
}

// Shows exactly one surface and hides the rest, so no combination of fast
// navigation can leave two stacked on top of each other.
function showPreviewSurface(id) {
  PV_SURFACES.forEach(function (s) {
    var el = $(s);
    if (el) el.classList.toggle('hidden', s !== id);
  });
  $('lb-loading').classList.toggle('hidden', !!id);
  $('lb-zoom').classList.toggle('show', id === 'lb-img');
}

// The download plate, used both for "we cannot render this type" and for "we
// tried and the browser refused the codec".
function showPreviewFallback(file, title, sub) {
  var ext = getFileExt(file.filename || file.name || '');
  var cat = getFileCategory(file);
  $('lb-empty-icon').innerHTML = getFileIconSvg(cat, ext);
  $('lb-empty-title').textContent = title || 'Pratinjau tidak tersedia';
  $('lb-empty-sub').textContent = sub || 'Unduh berkas untuk membukanya secara lokal';
  $('lb-empty-download').href = '/api/download/' + file.file_key;
  showPreviewSurface('lb-nopreview');
}

/* ZOOM — the image is given an explicit pixel width and the stage scrolls.
   A transform + drag handler was the alternative and it is worse: the scroll
   position is not preserved, the pointer can escape the element mid-drag, and
   the transformed box does not contribute to the scrollable area, so the top of
   a zoomed portrait becomes unreachable. */
function pvApplyZoom() {
  var img = $('lb-img');
  var label = $('lb-zoom-level');
  if (label) label.textContent = Math.round(pvZoom * 100) + '%';
  if (!img || img.classList.contains('hidden')) return;

  if (pvZoom <= 1) {
    img.classList.remove('zoomed');
    img.style.width = '';
    img.style.height = '';
    return;
  }

  var stage = $('lb-stage');
  var pad = 32;
  var availW = Math.max(stage.clientWidth - pad, 80);
  var availH = Math.max(stage.clientHeight - pad, 80);
  var nw = img.naturalWidth || availW;
  var nh = img.naturalHeight || availH;
  // The zoom is relative to the *fitted* size, not to the file's own pixels, so
  // 100% means "as large as it was on screen" for a huge photo and for a small
  // one alike. Never scale a small image up past its own resolution at 100%.
  var fit = Math.min(availW / nw, availH / nh, 1);
  img.classList.add('zoomed');
  img.style.width = Math.round(nw * fit * pvZoom) + 'px';
  img.style.height = 'auto';
}

function pvSetZoom(z) {
  pvZoom = Math.max(PV_ZOOM_STEPS[0], Math.min(PV_ZOOM_STEPS[PV_ZOOM_STEPS.length - 1], z));
  pvApplyZoom();
}

function pvZoomStep(dir) {
  var i = PV_ZOOM_STEPS.indexOf(pvZoom);
  if (i < 0) {
    // Landed on a value not in the ladder (a toggle-click): snap to the nearest.
    i = 0;
    for (var k = 0; k < PV_ZOOM_STEPS.length; k++) {
      if (Math.abs(PV_ZOOM_STEPS[k] - pvZoom) < Math.abs(PV_ZOOM_STEPS[i] - pvZoom)) i = k;
    }
  }
  pvSetZoom(PV_ZOOM_STEPS[Math.max(0, Math.min(PV_ZOOM_STEPS.length - 1, i + dir))]);
}

/* ENTRY POINTS */

// Every file opens the viewer now. Previously an unsupported type triggered a
// download the moment you clicked its card, which is a surprising amount of
// traffic for a mis-click; the plate offers the download instead of performing
// it, and keeps the arrow keys working through the rest of the list.
function openLightboxByFile(file) {
  openLightbox(file);
}

function openLightbox(file) {
  var lb = $('lightbox');
  lb.classList.remove('hidden');
  // The opacity transition needs the element to be laid out at opacity 0 for one
  // frame before .active lands, or it snaps in without the fade.
  requestAnimationFrame(function () { lb.classList.add('active'); });
  document.body.style.overflow = 'hidden';

  state.lightboxList = (state.filteredFiles || []).slice();
  state.lightboxIndex = state.lightboxList.findIndex(function (f) { return f.file_key === file.file_key; });
  if (state.lightboxIndex < 0) {
    state.lightboxList = [file];
    state.lightboxIndex = 0;
  }

  var many = state.lightboxList.length > 1;
  $('lb-prev').classList.toggle('hidden', !many);
  $('lb-next').classList.toggle('hidden', !many);

  loadLightboxContent(state.lightboxList[state.lightboxIndex]);
}

function loadLightboxContent(file) {
  if (!file) return;

  // Invalidate everything still in flight from the previous file.
  var token = ++pvToken;
  if (pvAbort) { try { pvAbort.abort(); } catch (e) {} pvAbort = null; }
  pvResetMedia();
  if ($('lb-quality')) $('lb-quality').classList.add('hidden');
  pvZoom = 1;

  var name = file.filename || file.name || 'Pratinjau';
  var size = formatBytes(file.total_size || file.size);
  var cat = getFileCategory(file);
  var ext = getFileExt(name);
  var kind = previewKind(file);

  $('lb-title-text').textContent = name;
  $('lb-title-text').title = name;
  $('lb-title-icon').innerHTML = getFileIconSvg(cat, ext);
  $('lb-meta').textContent = size + (ext ? ' · ' + ext.toUpperCase() : '');
  $('lb-counter').textContent = state.lightboxList.length > 1
    ? (state.lightboxIndex + 1) + ' / ' + state.lightboxList.length
    : '';
  $('lb-download').href = '/api/download/' + file.file_key;
  $('lb-download-original').href = '/api/download-original/' + file.file_key;
  $('lb-newtab').href = '/api/preview/' + file.file_key;

  showPreviewSurface(null);
  $('lb-loading-text').textContent = 'Memuat…';

  if (kind === 'image') {
    var img = $('lb-img');
    var qualityBtn = $('lb-quality');
    var key = encodeURIComponent(file.file_key);
    var fullRequested = false;
    var fullTimer = null;

    function paintImage(src) {
      img.onload = null;
      img.onerror = null;
      img.classList.remove('pv-blur');
      // The candidate Image has already decoded this URL, so the swap paints
      // from cache. A two-frame focus pull makes the tier change feel deliberate.
      img.classList.add('pv-swapping');
      img.src = src;
      requestAnimationFrame(function () {
        requestAnimationFrame(function () { img.classList.remove('pv-swapping'); });
      });
      showPreviewSurface('lb-img');
      pvApplyZoom();
    }

    function loadFullImage() {
      if (fullRequested || token !== pvToken) return;
      fullRequested = true;
      clearTimeout(fullTimer);
      qualityBtn.classList.add('hidden');
      var hi = new Image();
      hi.onload = function () {
        if (token !== pvToken) return;
        paintImage(hi.src);
      };
      hi.onerror = function () {
        if (token !== pvToken) return;
        qualityBtn.textContent = 'Coba lagi versi penuh';
        qualityBtn.classList.remove('hidden');
      };
      hi.src = '/api/full/' + key;
    }

    // Tier 1 — the grid's cached 320px thumbnail, blurred. Painted from disk
    // cache, so the stage is never empty even on a slow connection.
    img.onload = function () {
      if (token === pvToken) showPreviewSurface('lb-img');
    };
    img.onerror = null;
    img.classList.add('pv-blur');
    img.src = '/api/thumb/' + key;

    // Tier 2 — Telegram's largest pre-rendered variant. A few dozen KB, no
    // original download, no Sharp. This is the "agak jernih" image.
    var medium = new Image();
    medium.onload = function () {
      if (token !== pvToken) return;
      paintImage(medium.src);
      qualityBtn.textContent = 'Muat versi penuh';
      qualityBtn.classList.remove('hidden');
      // Tier 3 — only for this photo, only after it has been on screen a while.
      fullTimer = setTimeout(loadFullImage, 2500);
    };
    medium.onerror = function () {
      if (token !== pvToken) return;
      // No native variant (rare): /api/preview recompresses the original.
      var fb = new Image();
      fb.onload = function () { if (token === pvToken) paintImage(fb.src); };
      fb.onerror = function () {
        if (token !== pvToken) return;
        img.classList.remove('pv-blur');
        showPreviewFallback(file, 'Gambar tidak dapat ditampilkan',
          'Berkas mungkin rusak atau formatnya tidak didukung browser');
      };
      fb.src = '/api/preview/' + key;
    };
    medium.src = '/api/medium/' + key;

    qualityBtn.onclick = loadFullImage;
    return;
  }

  if (kind === 'video' || kind === 'audio') {
    var isVideo = kind === 'video';
    var el = $(isVideo ? 'lb-video' : 'lb-audio');
    // A container that cannot be decoded (mkv, avi, wmv) reaches `error` rather
    // than throwing, and it is the only reliable signal — there is no list of
    // codecs a given browser will accept that stays true for long.
    el.onerror = function () {
      if (token !== pvToken) return;
      showPreviewFallback(file,
        (isVideo ? 'Video' : 'Audio') + ' ini tidak didukung browser',
        'Kontainer ' + (ext ? ext.toUpperCase() + ' ' : '') + 'tidak dapat diputar langsung. Unduh untuk memutarnya di pemutar lokal.');
    };
    el.onloadedmetadata = el.onloadeddata = function () {
      if (token === pvToken) $('lb-loading').classList.add('hidden');
    };
    if (isVideo) {
      el.poster = '/api/thumb/' + encodeURIComponent(file.file_key);
      el.preload = 'metadata';
      el.playsInline = true;
      showPreviewSurface('lb-video');
    } else {
      $('lb-audio-title').textContent = name;
      $('lb-audio-size').textContent = size;
      showPreviewSurface('lb-audio-container');
      var disc = $('lb-audio-disc');
      el.onplay = function () { disc.classList.add('playing'); };
      el.onpause = function () { disc.classList.remove('playing'); };
    }
    el.src = '/api/stream/' + file.file_key;
    el.load();
    return;
  }

  if (kind === 'pdf') {
    var frame = $('lb-pdf');
    // The frame reports load for an error page just as happily as for a PDF, so
    // there is nothing to verify here — the browser's own viewer takes over.
    frame.onload = function () { if (token === pvToken) $('lb-loading').classList.add('hidden'); };
    frame.src = '/api/preview/' + file.file_key;
    showPreviewSurface('lb-pdf');
    return;
  }

  if (kind === 'text') {
    $('lb-loading-text').textContent = 'Mengunduh berkas…';
    pvAbort = typeof AbortController === 'function' ? new AbortController() : null;
    fetch('/api/text/' + file.file_key, pvAbort ? { signal: pvAbort.signal } : undefined)
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (data) {
        if (token !== pvToken) return;
        $('lb-text').textContent = data.text || '';
        var note = $('lb-text-note');
        if (data.truncated) {
          note.textContent = 'Menampilkan ' + formatBytes(data.bytes) + ' pertama dari ' +
            formatBytes(data.totalBytes) + '. Unduh berkas untuk melihat seluruhnya.';
          note.classList.remove('hidden');
        } else {
          note.classList.add('hidden');
        }
        showPreviewSurface('lb-text-wrap');
      })
      .catch(function (err) {
        if (token !== pvToken || (err && err.name === 'AbortError')) return;
        showPreviewFallback(file, 'Gagal memuat isi berkas',
          err && err.message ? err.message : 'Coba unduh berkasnya');
      });
    return;
  }

  showPreviewFallback(file, 'Pratinjau tidak tersedia',
    ext ? 'Berkas ' + ext.toUpperCase() + ' tidak dapat ditampilkan di browser' : null);
}

// Detaching src (rather than only pausing) is what stops a half-buffered video
// from carrying on downloading in the background after you have moved on.
function pvResetMedia() {
  ['lb-video', 'lb-audio'].forEach(function (id) {
    var el = $(id);
    if (!el) return;
    el.onerror = el.onloadeddata = el.onplay = el.onpause = null;
    try { el.pause(); } catch (e) {}
    el.removeAttribute('src');
    el.removeAttribute('poster');
    try { el.load(); } catch (e) {}
  });
  var img = $('lb-img');
  if (img) {
    img.onload = img.onerror = null;
    img.removeAttribute('src');
    img.style.width = '';
    img.style.height = '';
    img.classList.remove('zoomed');
    img.classList.remove('pv-blur');
  }
  var frame = $('lb-pdf');
  if (frame) { frame.onload = null; frame.removeAttribute('src'); }
  var disc = $('lb-audio-disc');
  if (disc) disc.classList.remove('playing');
  var stage = $('lb-stage');
  if (stage) { stage.scrollTop = 0; stage.scrollLeft = 0; }
}

function closeLightbox() {
  var lb = $('lightbox');
  pvToken++;                 // nothing still loading may write to the DOM
  if (pvAbort) { try { pvAbort.abort(); } catch (e) {} pvAbort = null; }
  lb.classList.remove('active');
  document.body.style.overflow = '';
  setTimeout(function () {
    lb.classList.add('hidden');
    pvResetMedia();
    showPreviewSurface(null);
  }, 200);
}

function lightboxStep(dir) {
  var n = state.lightboxList.length;
  if (n === 0) return;
  state.lightboxIndex = (state.lightboxIndex + dir + n) % n;
  loadLightboxContent(state.lightboxList[state.lightboxIndex]);
}

function lightboxNext() { lightboxStep(1); }
function lightboxPrev() { lightboxStep(-1); }

function lightboxDelete() {
  if (state.lightboxList.length === 0) return;
  var file = state.lightboxList[state.lightboxIndex];
  showConfirm('Hapus "' + (file.filename || file.name || 'file') + '"?', function () {
    api('/api/files/' + file.file_key, { method: 'DELETE' })
      .then(function () {
        showToast('Berkas dihapus', 'success');
        // Stay in the viewer and move to the neighbour, which is what you want
        // when clearing several files in a row. Closing on the last one.
        state.lightboxList.splice(state.lightboxIndex, 1);
        if (state.lightboxList.length === 0) {
          closeLightbox();
        } else {
          if (state.lightboxIndex >= state.lightboxList.length) state.lightboxIndex = 0;
          var many = state.lightboxList.length > 1;
          $('lb-prev').classList.toggle('hidden', !many);
          $('lb-next').classList.toggle('hidden', !many);
          loadLightboxContent(state.lightboxList[state.lightboxIndex]);
        }
        loadFiles();
      })
      .catch(function (err) {
        showToast('Gagal menghapus berkas' + (err && err.message ? ': ' + err.message : ''), 'error');
      });
  }, 'Hapus Berkas');
}

/* ─────────────────────────────────────────────────────────────
   UPLOAD
   ───────────────────────────────────────────────────────────── */
/* The queue lives in IndexedDB, not in memory. A hard refresh used to drop
   every File object and turn an 80-file batch into "Selesai" with nothing
   uploaded; the blob is structured-cloneable, so it survives the reload and
   the queue picks up where it left off. */
var UPLOAD_DB = 'drive-uyee-uploads';
var uploadDbPromise = null;

function openUploadDb() {
  if (uploadDbPromise) return uploadDbPromise;
  uploadDbPromise = new Promise(function (resolve, reject) {
    if (!window.indexedDB) return reject(new Error('IndexedDB unavailable'));
    var req = indexedDB.open(UPLOAD_DB, 1);
    req.onupgradeneeded = function () {
      var db = req.result;
      if (!db.objectStoreNames.contains('files')) db.createObjectStore('files', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'id' });
    };
    req.onsuccess = function () { resolve(req.result); };
    req.onerror = function () { reject(req.error); };
  });
  return uploadDbPromise;
}

function idbWrite(store, value) {
  return openUploadDb().then(function (db) {
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(store, 'readwrite');
      tx.objectStore(store).put(value);
      tx.oncomplete = function () { resolve(); };
      tx.onerror = function () { reject(tx.error); };
    });
  });
}

function idbRemove(store, id) {
  return openUploadDb().then(function (db) {
    return new Promise(function (resolve) {
      var tx = db.transaction(store, 'readwrite');
      tx.objectStore(store).delete(id);
      tx.oncomplete = resolve;
      tx.onerror = resolve;
    });
  });
}

function idbReadAll(store) {
  return openUploadDb().then(function (db) {
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(store, 'readonly');
      var req = tx.objectStore(store).getAll();
      req.onsuccess = function () { resolve(req.result || []); };
      req.onerror = function () { reject(req.error); };
    });
  });
}

function saveUploadMeta(up, immediate) {
  clearTimeout(up._saveTimer);
  var meta = { id: up.id, status: up.status, progress: up.progress, error: up.error || '', updatedAt: Date.now() };
  function write() { idbWrite('meta', meta).catch(function () {}); }
  if (immediate) write();
  else up._saveTimer = setTimeout(write, 350);
}

function forgetUpload(up) {
  clearTimeout(up._saveTimer);
  idbRemove('meta', up.id).catch(function () {});
  idbRemove('files', up.id).catch(function () {});
}

function restoreUploadQueue() {
  if (!window.indexedDB) return;
  Promise.all([idbReadAll('files'), idbReadAll('meta')]).then(function (results) {
    var files = results[0], metas = results[1];
    var byId = {};
    metas.forEach(function (m) { byId[m.id] = m; });
    files.forEach(function (rec) {
      var m = byId[rec.id] || {};
      // Anything that was in flight when the tab died goes back to the queue.
      var status = m.status === 'uploading' ? 'pending' : (m.status || 'pending');
      state.uploads.push({
        id: rec.id,
        name: rec.name,
        size: rec.size,
        file: rec.file,
        progress: status === 'done' ? 1 : (m.progress || 0),
        status: status,
        error: m.error || '',
        addedAt: rec.addedAt || Date.now(),
      });
    });
    if (!state.uploads.length) return;
    showUploadPanel();
    renderUploadItems();
    pumpUploadQueue();
  }).catch(function () {});
}

function handleFiles(fileList) {
  var files = Array.prototype.slice.call(fileList);
  if (files.length === 0) return;

  files.forEach(function (file) {
    var upload = {
      id: 'up-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
      name: file.webkitRelativePath || file.name,
      size: file.size,
      progress: 0,
      status: 'pending',
      file: file,
      addedAt: Date.now(),
    };
    state.uploads.push(upload);
    idbWrite('files', {
      id: upload.id, name: upload.name, size: upload.size,
      file: file, addedAt: upload.addedAt,
    }).catch(function () {});
    saveUploadMeta(upload, true);
  });

  showUploadPanel();
  renderUploadItems();
  pumpUploadQueue();
}

/* Panel unggahan: muncul dan menghilang dengan geser+redup, bukan berkedip.

   Dua hal yang dulu salah:
   1. `hidden` dipakai untuk menyembunyikan, jadi elemennya lenyap seketika —
      itulah kedipan yang terlihat setiap kali daftar unggahan disegarkan.
   2. Tidak ada yang menutupnya setelah semua berkas selesai, sehingga panel
      kosong menetap di layar sampai ditutup manual.

   Sekarang visibilitasnya lewat kelas `up-hidden` (opacity + transform), dan
   setelah antrean kosong panel menutup sendiri dengan jeda yang cukup untuk
   membaca "Selesai". */
var uploadPanelTimer = null;

function showUploadPanel() {
  var panel = $('upload-panel');
  if (!panel) return;
  if (uploadPanelTimer) { clearTimeout(uploadPanelTimer); uploadPanelTimer = null; }
  panel.classList.remove('hidden');
  // Satu frame sebelum transisi dimulai, supaya browser sempat menghitung
  // posisi awal; tanpa ini kelasnya dilepas dan transisinya tidak jalan.
  requestAnimationFrame(function () {
    requestAnimationFrame(function () { panel.classList.remove('up-hidden'); });
  });
}

function hideUploadPanel(segera) {
  var panel = $('upload-panel');
  if (!panel) return;
  panel.classList.add('up-hidden');
  if (uploadPanelTimer) clearTimeout(uploadPanelTimer);
  if (segera === true) {
    panel.classList.add('hidden');
    return;
  }
  // `hidden` baru dipasang setelah transisinya selesai, jadi elemennya benar
  // benar tidak ikut menerima klik selama animasi.
  uploadPanelTimer = setTimeout(function () {
    panel.classList.add('hidden');
    uploadPanelTimer = null;
  }, 240);
}

// Collapse state is persisted, so a hard refresh does not silently expand the
// panel back over the grid.
var UPLOAD_COLLAPSE_KEY = 'drive-upload-collapsed';
function isUploadPanelCollapsed() {
  try { return localStorage.getItem(UPLOAD_COLLAPSE_KEY) === '1'; } catch (e) { return false; }
}
function applyUploadCollapse(collapsed) {
  try { localStorage.setItem(UPLOAD_COLLAPSE_KEY, collapsed ? '1' : '0'); } catch (e) {}
  var panel = $('upload-panel');
  if (panel) panel.classList.toggle('up-collapsed', !!collapsed);
}

// Dipanggil setelah semua unggahan selesai: beri jeda singkat supaya status
// terakhir sempat terbaca, lalu tutup.
function jadwalkanTutupPanelUnggahan() {
  if (uploadPanelTimer) clearTimeout(uploadPanelTimer);
  uploadPanelTimer = setTimeout(function () {
    uploadPanelTimer = null;
    hideUploadPanel();
  }, 2600);
}

/* Menyegarkan daftar unggahan tanpa membangun ulang seluruh isinya.

   Versi lama mengosongkan `container.innerHTML` lalu membuat semuanya lagi.
   Setiap panggilan berarti setiap baris hilang lalu muncul kembali dalam satu
   frame — dan karena fungsi ini dipanggil tiap kali progres berubah, panelnya
   terlihat berkedip sepanjang unggahan. Sekarang barisnya dipakai ulang kalau
   sudah ada, dan hanya yang benar-benar berubah yang ditulis. */
function renderUploadItems() {
  var container = $('upload-items');
  if (!container) return;

  var active = state.uploads.filter(function (u) { return u.status === 'pending' || u.status === 'uploading'; });
  var doneCount = state.uploads.filter(function (u) { return u.status === 'done'; }).length;
  var totalBytes = 0, sentBytes = 0;
  state.uploads.forEach(function (u) {
    var w = u.size || 1;
    totalBytes += w;
    sentBytes += (u.progress || 0) * w;
  });
  var pct = totalBytes ? Math.round(sentBytes / totalBytes * 100) : 0;
  var titleEl = $('upload-panel-title');
  var title = state.uploads.length
    ? 'Unggah: ' + doneCount + '/' + state.uploads.length + ' · ' + pct + '%'
    : 'Unggah: 0 file';
  if (titleEl && titleEl.textContent !== title) titleEl.textContent = title;

  var globalFill = $('up-global-fill');
  if (globalFill) {
    var width = pct + '%';
    if (globalFill.style.width !== width) globalFill.style.width = width;
    globalFill.style.backgroundColor = state.uploads.some(function (u) { return u.status === 'error'; })
      ? 'rgb(var(--c-danger))' : 'rgb(var(--c-accent))';
  }

  var pingEl = $('upload-panel-ping');
  if (pingEl) pingEl.classList.toggle('up-dot-idle', active.length > 0);

  if (state.uploads.length === 0) {
    if (!container.querySelector('.up-empty')) {
      container.innerHTML = '<p class="up-empty text-center text-textGray text-xs py-4">Tidak ada unggahan aktif</p>';
    }
    return;
  }

  var kosong = container.querySelector('.up-empty');
  if (kosong) kosong.remove();

  var urut = state.uploads.slice().reverse();

  /* Baris yang tidak lagi ada di daftar dibuang, sisanya dipakai ulang. */
  var idDiinginkan = {};
  urut.forEach(function (u) { idDiinginkan['up-' + u.id] = true; });
  Array.prototype.slice.call(container.children).forEach(function (child) {
    if (child.id && !idDiinginkan[child.id]) child.remove();
  });

  urut.forEach(function (up) {
    var div = $('up-' + up.id);
    if (!div) {
      div = document.createElement('div');
      div.className = 'up-item';
      div.id = 'up-' + up.id;
      div.innerHTML =
        '<div class="up-row">' +
        '<span class="up-name"></span>' +
        '<span class="up-status"></span>' +
        '<button class="up-retry hidden" type="button">Ulangi</button>' +
        '</div>' +
        '<div class="up-bar"><div class="up-fill"></div></div>';
      container.appendChild(div);
    }
    updateUploadItem(up);
  });
}

function updateUploadItem(up) {
  var div = $('up-' + up.id);
  if (!div) return;
  var statusText = up.status === 'done' ? 'Selesai' : up.status === 'error' ? (up.error ? 'Gagal: ' + up.error : 'Gagal') : up.status === 'uploading' ? formatBytes(up.progress * up.size) + ' / ' + formatBytes(up.size) : 'Menunggu...';
  var fillColor = up.status === 'error' ? 'rgb(var(--c-danger))' : up.status === 'done' ? 'rgb(var(--c-success))' : 'rgb(var(--c-accent))';

  var nameEl = div.querySelector('.up-name');
  if (nameEl && nameEl.textContent !== up.name) {
    nameEl.textContent = up.name;
    nameEl.title = up.name;
  }

  // Hanya tulis bila nilainya benar-benar berubah: menulis ulang textContent
  // dengan isi yang sama tetap memicu kerja render dan ikut menyumbang kedipan.
  var statusEl = div.querySelector('.up-status');
  if (statusEl && statusEl.textContent !== statusText) statusEl.textContent = statusText;

  var retryEl = div.querySelector('.up-retry');
  if (retryEl) {
    retryEl.classList.toggle('hidden', up.status !== 'error');
    retryEl.onclick = function () { retryUpload(up.id); };
  }

  var fillEl = div.querySelector('.up-fill');
  if (fillEl) {
    var lebar = (up.progress * 100) + '%';
    if (fillEl.style.width !== lebar) fillEl.style.width = lebar;
    if (fillEl.style.backgroundColor !== fillColor) fillEl.style.backgroundColor = fillColor;
  }
}

/* Three concurrent XHRs. One worker meant an 80-file batch queued 79 files
   that could never start until the previous one had been fully stored by
   Telegram; the host has spare bandwidth, so let it use it. */
var UPLOAD_CONCURRENCY = 3;
var uploadActive = 0;

function pumpUploadQueue() {
  while (uploadActive < UPLOAD_CONCURRENCY) {
    var next = state.uploads.find(function (u) { return u.status === 'pending'; });
    if (!next) break;
    startUpload(next);
  }
  renderUploadItems();
  if (uploadActive > 0) return;
  if (state.uploads.some(function (u) { return u.status === 'pending' || u.status === 'uploading'; })) return;
  loadFiles();
  var failed = state.uploads.some(function (u) { return u.status === 'error'; });
  if (!failed && !isUploadPanelCollapsed()) jadwalkanTutupPanelUnggahan();
}

/* File besar (>4 MB) lewat upload chunked paralel: potongan 4 MB, 4 jalur
   bersamaan, SHA-256 per potongan diverifikasi server, lalu complete +
   polling status sampai file tercatat di Telegram. Sekali-kirim untuk
   file besar selalu mati di timeout relay (tembok ±3,5 MB, 2026-12-21). */
var CHUNKED_THRESHOLD = 4 * 1024 * 1024;
var CHUNK_PARALLEL = 4;

function sha256Hex(buffer) {
  return crypto.subtle.digest('SHA-256', buffer).then(function (digest) {
    return Array.prototype.map.call(new Uint8Array(digest), function (b) {
      return ('0' + b.toString(16)).slice(-2);
    }).join('');
  });
}

function pollUploadStatus(statusUrl, up) {
  return new Promise(function (resolve, reject) {
    var tries = 0;
    (function tick() {
      api(statusUrl).then(function (s) {
        if (s.status === 'done') return resolve(s);
        if (s.status === 'error') return reject(new Error(s.error || 'Upload gagal'));
        if (typeof s.telegramProgress === 'number') {
          up.progress = Math.min(0.99, 0.9 + s.telegramProgress / 1000);
          updateUploadItem(up);
        }
        if (++tries > 7200) return reject(new Error('Status upload tidak kunjung selesai'));
        setTimeout(tick, 2000);
      }).catch(function () {
        if (++tries > 7200) return reject(new Error('Status upload tidak bisa dicek'));
        setTimeout(tick, 3000);
      });
    })();
  });
}

function startChunkedUpload(up, settle) {
  var file = up.file;
  api('/api/upload-init', {
    method: 'POST',
    body: { filename: up.name, size: file.size, mimeType: file.type || 'application/octet-stream' }
  }).then(function (init) {
    if (init.skipped) { settle('done', ''); return null; }
    var chunkSize = init.chunkSize;
    var totalChunks = init.totalChunks;
    var nextIndex = 0;
    var sentBytes = 0;
    function sendChunk(index) {
      var start = index * chunkSize;
      var blob = file.slice(start, Math.min(file.size, start + chunkSize));
      return blob.arrayBuffer().then(function (buf) {
        return sha256Hex(buf).then(function (hex) {
          var attempt = 0;
          function tryOnce() {
            return fetch('/api/upload-chunk/' + init.uploadId + '/' + index, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/octet-stream', 'X-Chunk-Sha256': hex },
              body: buf
            }).then(function (res) {
              if (res.ok) return res.json();
              return res.json().catch(function () { return {}; }).then(function (d) {
                throw new Error(d.error || ('HTTP ' + res.status));
              });
            }).catch(function (err) {
              if (++attempt >= 5) throw err;
              return new Promise(function (r) { setTimeout(r, 1000 * attempt); }).then(tryOnce);
            });
          }
          return tryOnce();
        });
      }).then(function () {
        sentBytes += blob.size;
        up.progress = Math.min(0.9, sentBytes / file.size * 0.9);
        updateUploadItem(up);
        saveUploadMeta(up);
      });
    }
    function worker() {
      if (nextIndex >= totalChunks) return Promise.resolve();
      var index = nextIndex++;
      return sendChunk(index).then(worker);
    }
    var workers = [];
    for (var i = 0; i < Math.min(CHUNK_PARALLEL, totalChunks); i++) workers.push(worker());
    return Promise.all(workers).then(function () {
      return api('/api/upload-complete/' + init.uploadId, { method: 'POST', body: {} });
    }).then(function (done) {
      if (done.status === 'done') { settle('done', ''); return null; }
      return pollUploadStatus(done.statusUrl || ('/api/upload-status/' + init.uploadId), up)
        .then(function () { settle('done', ''); });
    });
  }).catch(function (err) {
    var reason = (err && err.message) || 'Koneksi terputus';
    showToast('Gagal mengunggah ' + up.name + ': ' + reason, 'error');
    settle('error', reason);
  });
}

function startUpload(up) {
  uploadActive++;
  up.status = 'uploading';
  saveUploadMeta(up, true);
  updateUploadItem(up);

  if (up.file && up.file.size > CHUNKED_THRESHOLD) {
    startChunkedUpload(up, function (status, reason) {
      up.status = status;
      up.error = reason || '';
      if (status === 'done') { up.progress = 1; forgetUpload(up); }
      else saveUploadMeta(up, true);
      updateUploadItem(up);
      uploadActive--;
      setTimeout(pumpUploadQueue, 60);
    });
    return;
  }

  var formData = new FormData();
  formData.append('file', up.file, up.name);

  var xhr = new XMLHttpRequest();
  xhr.upload.addEventListener('progress', function (e) {
    if (!e.lengthComputable) return;
    up.progress = Math.min(1, e.loaded / e.total);
    updateUploadItem(up);
    saveUploadMeta(up);
  });

  function settle(status, reason) {
    up.status = status;
    up.error = reason || '';
    if (status === 'done') {
      up.progress = 1;
      forgetUpload(up);
    } else {
      saveUploadMeta(up, true);
    }
    updateUploadItem(up);
    uploadActive--;
    setTimeout(pumpUploadQueue, 60);
  }

  xhr.addEventListener('load', function () {
    if (xhr.status === 202) {
      var accepted = {};
      try { accepted = JSON.parse(xhr.responseText) || {}; } catch (e) {}
      pollUploadStatus(accepted.statusUrl || ('/api/upload-status/' + up.id), up)
        .then(function () { settle('done', ''); })
        .catch(function (err) { settle('error', (err && err.message) || 'Upload gagal'); });
    } else if (xhr.status >= 200 && xhr.status < 300) {
      settle('done', '');
    } else {
      var reason = '';
      try { reason = (JSON.parse(xhr.responseText) || {}).error || ''; } catch (e) {}
      showToast('Gagal mengunggah ' + up.name + (reason ? ': ' + reason : ''), 'error');
      settle('error', reason);
    }
  });
  xhr.addEventListener('error', function () { settle('error', 'Koneksi terputus'); });
  xhr.addEventListener('abort', function () {
    // A reload aborts the XHR; keep the item queued so it resumes on restore.
    up.status = 'pending';
    saveUploadMeta(up, true);
    uploadActive--;
  });

  xhr.open('POST', '/api/upload');
  xhr.setRequestHeader('X-Upload-Id', up.id);
  xhr.send(formData);
  up._xhr = xhr;
}

// Upload dari URL: tempel link, server yang mengunduh lalu meneruskannya
// ke Telegram. Respons membawa directLink ke file di drive ini (disalin
// otomatis ke clipboard bila diizinkan browser).
function handleUrlUpload() {
  var input = $('url-input');
  var url = input && input.value ? input.value.trim() : '';
  if (!url) { showToast('Tempel dulu link file-nya.', 'error'); return; }
  var btn = $('btn-upload-url');
  if (btn) btn.disabled = true;
  showToast('Mengunduh dari URL…');
  api('/api/upload-url', { method: 'POST', body: { url: url } })
    .then(function (data) {
      if (data.accepted && data.statusUrl) {
        showToast('File besar — masih diproses di server…');
        return pollUploadStatus(data.statusUrl, { progress: 0 });
      }
      return data;
    })
    .then(function (data) {
      if (input) input.value = '';
      showToast(data.skipped ? 'Sudah ada (duplikat): ' + data.filename : 'Berhasil diunggah: ' + data.filename);
      if (data.directLink && navigator.clipboard) {
        navigator.clipboard.writeText(data.directLink).catch(function () {});
      }
      loadFiles();
    })
    .catch(function (err) { showToast('Gagal mengunggah dari URL: ' + (err.message || ''), 'error'); })
    .finally(function () { if (btn) btn.disabled = false; });
}

// Retry a failed row without re-picking the file.
function retryUpload(id) {
  var up = state.uploads.find(function (u) { return u.id === id; });
  if (!up || up.status !== 'error') return;
  up.status = 'pending';
  up.progress = 0;
  up.error = '';
  saveUploadMeta(up, true);
  showUploadPanel();
  pumpUploadQueue();
}

/* ─────────────────────────────────────────────────────────────
   SYNC
   ───────────────────────────────────────────────────────────── */
function handleSync() {
  var btn = $('btn-sync');
  var icon = btn.querySelector('.sync-icon');
  var text = btn.querySelector('.sync-text');
  /* Ikon sync tidak lagi diputar: animasi batang dipakai supaya seluruh
     aplikasi memakai satu bahasa gerak. Ikonnya disembunyikan, loadernya
     ditempel di sebelah teks.

     Versi netral (loader-mono) yang dipakai di sini: tombol Sync sudah berlatar
     hijau, dan lima rona di atasnya hanya akan terbaca sebagai bercak. */
  if (icon) icon.classList.add('hidden');
  var loader = btn.querySelector('.sync-loader');
  if (!loader) {
    loader = document.createElement('div');
    loader.className = 'loader loader-sm loader-5 loader-mono sync-loader';
    loader.innerHTML = '<span class="bar"></span><span class="bar"></span><span class="bar"></span><span class="bar"></span><span class="bar"></span>';
    btn.insertBefore(loader, text);
  }
  loader.classList.remove('hidden');
  text.textContent = 'Syncing...';

  function selesaiMuat() {
    if (icon) icon.classList.remove('hidden');
    if (loader) loader.classList.add('hidden');
    text.textContent = 'Sync';
  }

  api('/api/sync', { method: 'POST' })
    .then(function (data) {
      showToast(data.message || 'Sync dimulai');
      // Poll for sync completion
      var pollCount = 0;
      var pollInterval = setInterval(function () {
        api('/api/sync-status')
          .then(function (s) {
            if (!s.syncing || pollCount > 60) {
              clearInterval(pollInterval);
              selesaiMuat();
              loadFiles();
              if (s.syncing) { showToast('Sync masih berjalan...'); return; }
              // Report the tally. A silent finish was indistinguishable from a
              // sync that read nothing, which is how a run that had aborted
              // half-way still looked like a success.
              var p = s.progress || {};
              if (p.aborted) {
                showToast('Sync berhenti: ' + p.aborted, 'error');
              } else if (typeof p.scanned === 'number') {
                showToast(
                  p.added + ' berkas baru, ' + p.skipped + ' sudah ada' +
                  (p.errors ? ', ' + p.errors + ' gagal' : '') +
                  ' (' + p.scanned + ' pesan diperiksa)',
                  'success'
                );
              }
            }
          })
          .catch(function () { clearInterval(pollInterval); });
        pollCount++;
      }, 2000);
    })
    .catch(function (err) {
      showToast('Sync gagal: ' + (err && err.message ? err.message : 'kesalahan tak terduga'), 'error');
      selesaiMuat();
    });
}

/* ─────────────────────────────────────────────────────────────
   LOGS
   ───────────────────────────────────────────────────────────── */
function showLogsView() {
  $('files-container').classList.add('hidden');
  $('empty-state').classList.add('hidden');
  var tm = $('tempmail-container'); if (tm) tm.classList.add('hidden');
  $('logs-container').classList.remove('hidden');

  var tbody = $('logs-tbody');
  tbody.innerHTML = '';

  if (state.logs.length === 0) {
    tbody.innerHTML = '<tr><td colspan="4" class="p-8 text-center text-textGray text-xs">Tidak ada log aktivitas</td></tr>';
    return;
  }

  state.logs.forEach(function (log) {
    var tr = document.createElement('tr');
    tr.className = 'hover:bg-paper transition';
    var statusBadge = log.status === 'error' ?
      '<span class="text-red-600 font-semibold">ERROR</span>' :
      log.status === 'success' ?
      '<span class="text-emerald-600 font-semibold">SUCCESS</span>' :
      '<span class="text-textGray font-semibold">INFO</span>';
    tr.innerHTML =
      '<td class="p-3 font-mono text-textGray whitespace-nowrap">' + formatDate(log.timestamp) + '</td>' +
      '<td class="p-3 font-medium">' + escapeHtml(log.action || '-') + '</td>' +
      '<td class="p-3 text-textGray">' + escapeHtml(log.details || log.detail || '-') + '</td>' +
      '<td class="p-3">' + statusBadge + '</td>';
    tbody.appendChild(tr);
  });
}

function loadLogs() {
  api('/api/logs')
    .then(function (data) {
      state.logs = Array.isArray(data) ? data : (data.logs || []);
      if (state.activeCategory === 'logs') showLogsView();
    })
    .catch(function () {});
}

/* ─────────────────────────────────────────────────────────────
   TEMP MAIL
   ───────────────────────────────────────────────────────────── */
function showTempmailView() {
  $('files-container').classList.add('hidden');
  $('empty-state').classList.add('hidden');
  $('logs-container').classList.add('hidden');
  $('tempmail-container').classList.remove('hidden');
  renderTempmail();
}

function renderTempmail() {
  var addrEl = $('tempmail-address');
  addrEl.textContent = state.tempmailAddress || 'Belum ada alamat';

  var tbody = $('tempmail-tbody');
  tbody.innerHTML = '';
  var msgs = state.tempmailMessages;
  if (!msgs.length) {
    tbody.innerHTML = '<tr><td colspan="3" class="p-8 text-center text-textGray text-xs">' +
      (state.tempmailAddress ? 'Kotak masuk masih kosong. Pesan masuk akan muncul di sini.' : 'Buat alamat dulu untuk mulai menerima pesan.') +
      '</td></tr>';
    return;
  }
  msgs.forEach(function (m) {
    var tr = document.createElement('tr');
    tr.className = 'hover:bg-paper transition cursor-pointer';
    tr.innerHTML =
      '<td class="p-3 font-medium">' + escapeHtml(m.fromName || m.from || '-') + '</td>' +
      '<td class="p-3 text-textGray truncate max-w-xs">' + escapeHtml(m.subject) + '</td>' +
      '<td class="p-3 font-mono text-textGray whitespace-nowrap">' + formatDate(m.createdAt) + '</td>';
    tr.addEventListener('click', function () { openTempmailMessage(m.id); });
    tbody.appendChild(tr);
  });
}

function loadTempmail() {
  api('/api/tempmail/address')
    .then(function (d) {
      state.tempmailAddress = d.address || null;
      renderTempmail();
      if (d.address) return api('/api/tempmail/inbox').then(function (i) {
        state.tempmailMessages = i.messages || [];
        renderTempmail();
      });
      state.tempmailMessages = [];
    })
    .catch(function (err) {
      if (err.message !== 'Unauthorized') showToast('Gagal memuat temp mail: ' + (err.message || ''), 'error');
    });
}

function createTempmailAddress() {
  $('btn-tempmail-new').disabled = true;
  api('/api/tempmail/address', { method: 'POST' })
    .then(function (d) {
      state.tempmailAddress = d.address;
      state.tempmailMessages = [];
      showToast('Alamat baru dibuat: ' + d.address, 'success');
      renderTempmail();
    })
    .catch(function (err) { showToast('Gagal membuat alamat: ' + (err.message || ''), 'error'); })
    .finally(function () { $('btn-tempmail-new').disabled = false; });
}

function deleteTempmailAddress() {
  if (!state.tempmailAddress) return;
  showConfirm('Hapus alamat temp mail ini beserta semua isinya?', function () {
    api('/api/tempmail/address', { method: 'DELETE' })
      .then(function () {
        state.tempmailAddress = null;
        state.tempmailMessages = [];
        showToast('Alamat dihapus.', 'success');
        renderTempmail();
      })
      .catch(function (err) { showToast('Gagal menghapus: ' + (err.message || ''), 'error'); });
  }, 'Hapus Alamat');
}

function copyTempmailAddress() {
  if (!state.tempmailAddress) { showToast('Belum ada alamat untuk disalin.', 'error'); return; }
  navigator.clipboard.writeText(state.tempmailAddress)
    .then(function () { showToast('Alamat disalin.', 'success'); })
    .catch(function () { showToast('Gagal menyalin.', 'error'); });
}

function openTempmailMessage(id) {
  api('/api/tempmail/message/' + id)
    .then(function (m) {
      $('tempmail-reader-subject').textContent = m.subject || '(tanpa subjek)';
      var bodyEl = $('tempmail-reader-body');
      // text wins for readability; fall back to stripped html so markup never
      // reaches the DOM as nodes — this is an inbox, not a renderer.
      var shown = m.text || (m.html || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      bodyEl.textContent = shown || '(pesan kosong)';
      $('tempmail-reader').classList.remove('hidden');
    })
    .catch(function (err) { showToast('Gagal membaca pesan: ' + (err.message || ''), 'error'); });
}

function startTempmailPolling() {
  stopTempmailPolling();
  state.tempmailPoll = setInterval(function () {
    if (state.activeCategory !== 'tempmail' || !state.tempmailAddress) return;
    api('/api/tempmail/inbox')
      .then(function (i) { state.tempmailMessages = i.messages || []; renderTempmail(); })
      .catch(function () {});
  }, 15000);
}

function stopTempmailPolling() {
  if (state.tempmailPoll) { clearInterval(state.tempmailPoll); state.tempmailPoll = null; }
}

/* ─────────────────────────────────────────────────────────────
   SETTINGS
   ───────────────────────────────────────────────────────────── */
/* ─────────────────────────────────────────────────────────────
   BRAND — nama dan logo di sidebar
   ----------------------------------------------------------------
   Disimpan di localStorage, bukan di server. Keduanya murni tampilan dan hanya
   berarti bagi peramban yang membukanya; menaruhnya di server berarti satu
   permintaan jaringan setiap kali halaman dimuat demi dua potong teks.
   ------------------------------------------------------------- */
var BRAND_NAME_KEY = 'drive-brand-name';
var BRAND_LOGO_KEY = 'drive-brand-logo';
var BRAND_NAME_DEFAULT = 'Drive Uyee';

function terapkanBrand() {
  var nama = localStorage.getItem(BRAND_NAME_KEY) || BRAND_NAME_DEFAULT;
  var logo = localStorage.getItem(BRAND_LOGO_KEY) || '';

  var nameEl = $('brand-name');
  if (nameEl) nameEl.textContent = nama;
  // Judul tab ikut nama yang diset, supaya tab-nya mudah dikenali saat banyak
  // tab terbuka sekaligus.
  document.title = nama + ' — Telegram Cloud Storage';

  var img = $('brand-logo-img');
  var icon = $('brand-logo-icon');
  if (img && icon) {
    if (logo) {
      img.setAttribute('src', logo);
      img.classList.remove('hidden');
      icon.classList.add('hidden');
    } else {
      img.removeAttribute('src');
      img.classList.add('hidden');
      icon.classList.remove('hidden');
    }
  }

  terapkanIkonTab(logo);
}

/* Ikon tab mengikuti logo yang dipilih di Pengaturan.

   <link rel="icon"> hanya dibaca peramban saat halaman dimuat dan saat
   nilainya diganti, jadi cukup menunjuk elemen yang sudah ada itu ke data URL
   logonya. Kalau belum ada logo, berkas /favicon.svg bawaan yang dipakai —
   lebih baik daripada blok kosong, karena peramban akan meminta /favicon.ico
   dan menampilkan lambang generiknya sendiri kalau tautannya dilepas. */
function terapkanIkonTab(logo) {
  var link = document.querySelector('link[rel="icon"]');
  if (!link) return;
  link.setAttribute('href', logo || '/favicon.svg');
  var apple = document.querySelector('link[rel="apple-touch-icon"]');
  if (apple) apple.setAttribute('href', logo || '/favicon.svg');
}

function bacaLogoBerkas(file, cb) {
  if (!file) return cb('');
  if (file.size > 2 * 1024 * 1024) {
    showToast('Logo terlalu besar (maksimal 2 MB).', 'error');
    return cb(null);
  }
  var reader = new FileReader();
  reader.onload = function () { cb(String(reader.result || '')); };
  reader.onerror = function () { cb(null); };
  reader.readAsDataURL(file);
}

function openSettings() {
  $('settings-modal').classList.remove('hidden');
  var nameInput = $('s-brand-name');
  if (nameInput) nameInput.value = localStorage.getItem(BRAND_NAME_KEY) || '';
  perbaruiPratinjauLogo();
  api('/api/settings')
    .then(function (data) {
      $('s-chatid').value = data.chatId || '';
    })
    .catch(function () {});
}

function perbaruiPratinjauLogo() {
  var box = $('s-logo-preview');
  if (!box) return;
  var logo = localStorage.getItem(BRAND_LOGO_KEY) || '';
  if (logo) {
    box.innerHTML = '<img src="' + logo + '" alt="" class="w-full h-full object-cover">';
  } else {
    box.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="w-5 h-5 text-primary"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>';
  }
}

function closeSettings() {
  $('settings-modal').classList.add('hidden');
}

function saveSettings(e) {
  if (e) e.preventDefault();
  var chatId = $('s-chatid').value.trim();
  var btn = $('settings-save');
  var spin = btn.querySelector('.spin');
  var span = btn.querySelector('span');
  var errEl = $('settings-error');
  var successEl = $('settings-success');

  errEl.classList.add('hidden');
  successEl.classList.add('hidden');
  span.textContent = 'Menyimpan...';
  spin.classList.remove('hidden');

  /* Nama dan logo tidak menunggu server: keduanya berlaku seketika di sidebar,
     dan menyimpannya lokal berarti permintaan jaringan tidak perlu berhasil
     lebih dulu sebelum tampilannya berubah. */
  var nameInput = $('s-brand-name');
  if (nameInput) {
    var nama = nameInput.value.trim();
    if (nama) localStorage.setItem(BRAND_NAME_KEY, nama);
    else localStorage.removeItem(BRAND_NAME_KEY);
    terapkanBrand();
  }

  api('/api/settings', { method: 'POST', body: { chatId: chatId } })
    .then(function () {
      successEl.textContent = 'Pengaturan disimpan.';
      successEl.classList.remove('hidden');
    })
    .catch(function (err) {
      errEl.textContent = err.data && err.data.error ? err.data.error : 'Gagal menyimpan';
      errEl.classList.remove('hidden');
    })
    .finally(function () {
      span.textContent = 'Simpan';
      spin.classList.add('hidden');
    });
}

function lockDrive() {
  closeSettings();
  showLoginGate();
  showToast('Drive dikunci');
}

function logoutSession() {
  showConfirm('Keluar dari sesi Telegram? Anda perlu login OTP lagi untuk menggunakan drive.', function () {
    api('/api/logout', { method: 'POST' })
      .then(function () {
        state.setupNeeded = true;
        closeSettings();
        showSetupWizard();
      })
      .catch(function () { showToast('Gagal keluar sesi'); });
  }, 'Keluar Sesi');
}

/* Deliberately separate from Reset Drive: that one deletes files, this one only
   forgets the app registration. The Telegram session cannot outlive the
   credentials it was issued under, so the wizard is where this lands. */
function resetApiCredentials() {
  showConfirm('Hapus API ID dan API Hash yang tersimpan? Sesi Telegram saat ini berakhir dan Anda perlu memasukkan kredensial lagi dari my.telegram.org. Berkas tidak dihapus.', function () {
    api('/api/settings/reset-credentials', { method: 'POST' })
      .then(function () {
        showToast('Kredensial API direset');
        state.setupNeeded = true;
        closeSettings();
        showSetupWizard();
      })
      .catch(function () { showToast('Gagal mereset kredensial'); });
  }, 'Reset Kredensial API');
}

function resetDrive() {
  showConfirm('Reset drive? Semua berkas dan pengaturan akan dihapus permanen. Tindakan ini tidak dapat dibatalkan.', function () {
    api('/api/reset', { method: 'POST' })
      .then(function () {
        showToast('Drive direset');
        setTimeout(function () { location.reload(); }, 1000);
      })
      .catch(function () { showToast('Gagal mereset drive'); });
  }, 'Reset Drive');
}

/* ─────────────────────────────────────────────────────────────
   THEME
   ───────────────────────────────────────────────────────────── */
// Must match the .theme-anim duration in base.css: the class is removed a hair
// after the transition it enables has finished, so it is never left switched on.
var THEME_ANIM_MS = 460;
var themeAnimTimer = null;
var themeSpinTimer = null;

// The colour tokens live on <html>, so swapping the class is the whole theme
// change — one style recalculation, and .theme-anim turns that recalculation
// into a crossfade across every element instead of an instant repaint.
function toggleTheme() {
  var html = document.documentElement;
  var toDark = !html.classList.contains('dark');
  var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  if (!reduce) {
    html.classList.add('theme-anim');
    clearTimeout(themeAnimTimer);
    themeAnimTimer = setTimeout(function () { html.classList.remove('theme-anim'); }, THEME_ANIM_MS);

    var btn = $('btn-theme');
    if (btn) {
      // Restarting the animation needs the class gone for a frame, or a second
      // click within the duration does nothing at all.
      btn.classList.remove('theme-spin');
      void btn.offsetWidth;
      btn.classList.add('theme-spin');
      clearTimeout(themeSpinTimer);
      themeSpinTimer = setTimeout(function () { btn.classList.remove('theme-spin'); }, THEME_ANIM_MS);
    }
  }

  html.classList.toggle('dark', toDark);
  state.theme = toDark ? 'dark' : 'light';
  localStorage.setItem('drive-theme', state.theme);
  applyThemeUI();
}

// Keeps the browser's own chrome (the mobile address bar, the tab strip on some
// desktop builds) in step with the page instead of staying dark under a light UI.
function applyThemeColorMeta() {
  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', state.theme === 'dark' ? '#171717' : '#f7f7f8');
}

function applyThemeUI() {
  var dark = state.theme === 'dark';
  $('ic-sun').classList.toggle('hidden', dark);
  $('ic-moon').classList.toggle('hidden', !dark);
  applyThemeColorMeta();
}

/* ─────────────────────────────────────────────────────────────
   LAYOUT
   ───────────────────────────────────────────────────────────── */
function toggleLayout() {
  state.layout = state.layout === 'grid' ? 'list' : 'grid';
  localStorage.setItem('drive-layout', state.layout);
  updateLayoutUI();
  renderFiles();
}

function updateLayoutUI() {
  if (state.layout === 'grid') {
    $('ic-grid').classList.add('hidden');
    $('ic-list').classList.remove('hidden');
  } else {
    $('ic-grid').classList.remove('hidden');
    $('ic-list').classList.add('hidden');
  }
}

/* ─────────────────────────────────────────────────────────────
   CUSTOM DROPDOWN
   ───────────────────────────────────────────────────────────── */
function initCustomDropdown(dropdownId, onChange) {
  var dropdown = $(dropdownId);
  if (!dropdown) return;

  var trigger = dropdown.querySelector('.custom-dropdown-trigger');
  var menu = dropdown.querySelector('.custom-dropdown-menu');
  var label = dropdown.querySelector('.custom-dropdown-label');
  var items = dropdown.querySelectorAll('.custom-dropdown-item');

  function open() {
    dropdown.classList.add('open');
    trigger.setAttribute('aria-expanded', 'true');
    // Highlight selected
    var currentValue = dropdown.dataset.value;
    items.forEach(function (item) {
      item.classList.toggle('selected', item.dataset.value === currentValue);
    });
  }

  function close() {
    dropdown.classList.remove('open');
    trigger.setAttribute('aria-expanded', 'false');
  }

  function toggle() {
    if (dropdown.classList.contains('open')) close();
    else open();
  }

  trigger.addEventListener('click', function (e) {
    e.stopPropagation();
    toggle();
  });

  items.forEach(function (item) {
    item.addEventListener('click', function (e) {
      e.stopPropagation();
      var value = item.dataset.value;
      var text = item.textContent;
      dropdown.dataset.value = value;
      label.textContent = text;
      close();
      if (onChange) onChange(value);
    });
  });

  // Close when clicking outside
  document.addEventListener('click', function (e) {
    if (!dropdown.contains(e.target)) close();
  });

  // Close on Escape
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && dropdown.classList.contains('open')) close();
  });
}

/* ─────────────────────────────────────────────────────────────
   DRAG & DROP
   ───────────────────────────────────────────────────────────── */
function setupDragDrop() {
  var dropzone = $('dropzone');
  var dashboard = document.querySelector('#app-dashboard');
  if (!dashboard) return;

  ['dragenter','dragover'].forEach(function (evt) {
    dashboard.addEventListener(evt, function (e) {
      e.preventDefault();
      e.stopPropagation();
      dropzone.classList.add('dragover');
    });
  });

  ['dragleave','drop'].forEach(function (evt) {
    dashboard.addEventListener(evt, function (e) {
      e.preventDefault();
      e.stopPropagation();
      dropzone.classList.remove('dragover');
    });
  });

  dashboard.addEventListener('drop', function (e) {
    e.preventDefault();
    var files = e.dataTransfer.files;
    if (files && files.length > 0) handleFiles(files);
  });
}

/* ─────────────────────────────────────────────────────────────
   CONNECTION STATUS
   ───────────────────────────────────────────────────────────── */
/* Status sambungan tidak lagi punya indikator di sidebar. Yang tersisa hanya
   banner sesi di dalam area berkas, dan itu muncul sendiri saat ada yang perlu
   ditindak — jadi tidak ada elemen untuk disegarkan di sini. */
function updateConnectionStatus(status) {
  state.connectionState = status;
}

function checkConnection() {
  api('/api/settings')
    .then(function (data) {
      if (data.connected) updateConnectionStatus('connected');
      else updateConnectionStatus('disconnected');
      if (data.sessionRevoked) {
        $('session-banner').classList.remove('hidden');
      } else {
        $('session-banner').classList.add('hidden');
      }
    })
    .catch(function () {
      updateConnectionStatus('disconnected');
    });
}

/* ─────────────────────────────────────────────────────────────
   STORAGE INFO
   ───────────────────────────────────────────────────────────── */
/* Drive ini menumpang Telegram, yang tidak memberi kuota yang bisa dibaca dari
   sini. Bar-nya tetap penuh karena ruangnya memang tak terbatas — bukan
   dihitung terhadap angka karangan seperti 15 GB, yang dulu membuat bar
   bergerak dan menyiratkan ada dinding yang menghadang. Yang berubah hanya
   angka total terpakai di sebelah kiri. */
function updateStorageInfo() {
  var totalSize = state.files.reduce(function (sum, f) { return sum + (f.total_size || f.size || 0); }, 0);

  var usedEl = $('storage-used');
  var fillEl = $('storage-fill');
  var pctEl = $('storage-percent');
  if (usedEl) usedEl.textContent = formatBytes(totalSize);
  if (fillEl) fillEl.style.width = '100%';
  if (pctEl) pctEl.textContent = '\u221E';
}

/* ─────────────────────────────────────────────────────────────
   NAVIGATION
   ───────────────────────────────────────────────────────────── */
function setCategory(category) {
  state.activeCategory = category;
  $$('.nav-btn').forEach(function (btn) {
    btn.classList.toggle('active', btn.dataset.category === category);
  });

  if (category === 'logs') {
    stopTempmailPolling();
    loadLogs();
  } else if (category === 'tempmail') {
    showTempmailView();
    loadTempmail();
    startTempmailPolling();
  } else {
    stopTempmailPolling();
    applyFilters();
  }

  /* Judul kategori tidak lagi ditampilkan: satu-satunya tempat judul itu muncul
     adalah label di atas daftar berkas, dan nilainya berubah tiap kali menu
     kategori diklik tanpa memberi keterangan baru — nama berkasnya sudah
     menjelaskan isinya. Kategori aktif tetap terbaca dari sorotan di sidebar. */
}

/* ─────────────────────────────────────────────────────────────
   SEARCH
   ───────────────────────────────────────────────────────────── */
function handleSearch(e) {
  state.searchQuery = e.target.value.trim();
  var clearBtn = $('search-clear');
  if (state.searchQuery) clearBtn.classList.remove('hidden');
  else clearBtn.classList.add('hidden');
  applyFilters();
}

function clearSearch() {
  $('search-input').value = '';
  state.searchQuery = '';
  $('search-clear').classList.add('hidden');
  applyFilters();
}

/* ─────────────────────────────────────────────────────────────
   EVENT BINDING
   ───────────────────────────────────────────────────────────── */
function bindEvents() {
  // Login
  $('login-form').addEventListener('submit', handleLogin);

  // Setup wizard
  $('setup-form-step1').addEventListener('submit', handleSendCode);
  $('setup-form-step2').addEventListener('submit', handleSignIn);
  $('btn-back-step1').addEventListener('click', function () {
    $('setup-form-step2').classList.add('hidden');
    $('setup-form-step1').classList.remove('hidden');
    setWizardStep(1);
  });

  // Navigation
  $$('.nav-btn').forEach(function (btn) {
    btn.addEventListener('click', function () {
      setCategory(btn.dataset.category);
    });
  });

  // Reload the current listing
  var refreshBtn = $('btn-refresh');
  if (refreshBtn) {
    refreshBtn.addEventListener('click', function () {
      if (state.activeCategory === 'logs') loadLogs();
      else if (state.activeCategory === 'tempmail') loadTempmail();
      else loadFiles();
    });
  }

  // Search
  $('search-input').addEventListener('input', handleSearch);
  $('search-clear').addEventListener('click', clearSearch);

  // Filters
  initCustomDropdown('dd-sort', function (value) {
    state.sortBy = value;
    applyFilters();
  });
  initCustomDropdown('dd-size', function (value) {
    state.sizeFilter = value;
    applyFilters();
  });
  $('filter-extension').addEventListener('input', function (e) {
    state.extensionFilter = e.target.value;
    applyFilters();
  });

  // Upload
  $('btn-upload-file').addEventListener('click', function () { $('file-input').click(); });
  $('btn-upload-folder').addEventListener('click', function () { $('folder-input').click(); });
  $('btn-upload-url').addEventListener('click', handleUrlUpload);
  $('url-input').addEventListener('keydown', function (e) { if (e.key === 'Enter') handleUrlUpload(); });
  $('file-input').addEventListener('change', function (e) { handleFiles(e.target.files); e.target.value = ''; });
  $('folder-input').addEventListener('change', function (e) { handleFiles(e.target.files); e.target.value = ''; });

  // Upload panel
  $('upload-panel-close').addEventListener('click', function () { hideUploadPanel(); });
  $('upload-panel-toggle').addEventListener('click', function () {
    applyUploadCollapse(!isUploadPanelCollapsed());
  });

  // Selection & duplicate tools
  $('btn-select-mode').addEventListener('click', function () {
    toggleBulkMode();
    $('btn-select-mode').classList.toggle('active', state.isBulkMode);
  });
  $('btn-duplicates').addEventListener('click', toggleDuplicates);

  // Sync
  $('btn-sync').addEventListener('click', handleSync);

  // Temp mail
  $('btn-tempmail-copy').addEventListener('click', copyTempmailAddress);
  $('btn-tempmail-refresh').addEventListener('click', loadTempmail);
  $('btn-tempmail-new').addEventListener('click', createTempmailAddress);
  $('btn-tempmail-delete').addEventListener('click', deleteTempmailAddress);
  $('btn-tempmail-close-reader').addEventListener('click', function () {
    $('tempmail-reader').classList.add('hidden');
  });

  // Layout
  $('btn-layout').addEventListener('click', toggleLayout);

  // Theme
  $('btn-theme').addEventListener('click', toggleTheme);

  // Settings
  $('btn-settings').addEventListener('click', openSettings);
  $('settings-close').addEventListener('click', closeSettings);
  $('settings-cancel').addEventListener('click', closeSettings);
  $('settings-form').addEventListener('submit', saveSettings);

  // Brand: nama dan logo
  var pickLogo = $('btn-pick-logo');
  var logoInput = $('s-brand-logo');
  if (pickLogo && logoInput) {
    pickLogo.addEventListener('click', function () { logoInput.click(); });
    logoInput.addEventListener('change', function (e) {
      var berkas = e.target.files && e.target.files[0];
      bacaLogoBerkas(berkas, function (dataUrl) {
        if (dataUrl === null) return;            // ditolak: pesannya sudah muncul
        if (dataUrl) localStorage.setItem(BRAND_LOGO_KEY, dataUrl);
        perbaruiPratinjauLogo();
        terapkanBrand();
      });
      e.target.value = '';
    });
  }
  var clearLogo = $('btn-clear-logo');
  if (clearLogo) {
    clearLogo.addEventListener('click', function () {
      localStorage.removeItem(BRAND_LOGO_KEY);
      perbaruiPratinjauLogo();
      terapkanBrand();
    });
  }
  $('btn-lock').addEventListener('click', lockDrive);
  $('btn-logout').addEventListener('click', logoutSession);
  $('btn-reset-drive').addEventListener('click', resetDrive);
  $('btn-reset-creds').addEventListener('click', resetApiCredentials);

  // Confirm modal
  $('confirm-close').addEventListener('click', function () {
    $('confirm-modal').classList.add('hidden');
  });

  // Context menu
  document.addEventListener('click', hideContextMenu);
  document.addEventListener('contextmenu', function (e) {
    if (!e.target.closest('#files-container')) hideContextMenu();
  });
  $('ctx-download').addEventListener('click', function () {
    if (state.contextFile) window.open('/api/download/' + state.contextFile.file_key, '_blank');
    hideContextMenu();
  });
  $('ctx-preview').addEventListener('click', function () {
    if (state.contextFile) openLightboxByFile(state.contextFile);
    hideContextMenu();
  });
  $('ctx-delete').addEventListener('click', function () {
    if (state.contextFile) {
      var file = state.contextFile;
      showConfirm('Hapus "' + (file.filename || file.name || 'file') + '"?', function () {
        api('/api/files/' + file.file_key, { method: 'DELETE' })
          .then(function () { showToast('Berkas dihapus'); loadFiles(); })
          .catch(function () { showToast('Gagal menghapus'); });
      }, 'Hapus Berkas');
    }
    hideContextMenu();
  });

  // Preview viewer
  $('lb-close').addEventListener('click', closeLightbox);
  $('lb-prev').addEventListener('click', function (e) { e.stopPropagation(); lightboxPrev(); });
  $('lb-next').addEventListener('click', function (e) { e.stopPropagation(); lightboxNext(); });
  $('lb-delete').addEventListener('click', lightboxDelete);
  $('lb-zoom-in').addEventListener('click', function () { pvZoomStep(1); });
  $('lb-zoom-out').addEventListener('click', function () { pvZoomStep(-1); });

  // Click the image to toggle between fit and 2×, the way Drive does. Clicking
  // the empty stage around it closes — but only the stage itself, so a click
  // landing on a control or on the file never dismisses the viewer.
  $('lb-img').addEventListener('click', function (e) {
    e.stopPropagation();
    if (this.classList.contains('pv-blur')) return;
    pvSetZoom(pvZoom > 1 ? 1 : 2);
  });
  $('lb-stage').addEventListener('click', function (e) {
    if (e.target === $('lb-stage') || e.target === $('lb-fit')) closeLightbox();
  });

  // A zoomed image is sized in pixels against the stage, so the stage changing
  // size has to recompute it or the zoom drifts away from what the label says.
  window.addEventListener('resize', function () {
    if ($('lightbox').classList.contains('active')) pvApplyZoom();
  });

  // Bulk bar
  $('bulk-select-all').addEventListener('click', selectAll);
  $('bulk-download').addEventListener('click', bulkDownload);
  $('bulk-delete').addEventListener('click', bulkDelete);
  $('bulk-cancel').addEventListener('click', function () {
    state.isBulkMode = false;
    state.selectedIds.clear();
    updateBulkBar();
    applyFilters();
  });

  // Keyboard shortcuts
  document.addEventListener('keydown', function (e) {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;

    if (e.key === 'Escape') {
      if ($('lightbox').classList.contains('active')) closeLightbox();
      else if (!$('settings-modal').classList.contains('hidden')) closeSettings();
      else if (!$('confirm-modal').classList.contains('hidden')) $('confirm-modal').classList.add('hidden');
      else if (state.isBulkMode) {
        state.isBulkMode = false;
        state.selectedIds.clear();
        updateBulkBar();
        applyFilters();
      }
      hideContextMenu();
    }

    if ($('lightbox').classList.contains('active')) {
      if (e.key === 'ArrowLeft') lightboxPrev();
      if (e.key === 'ArrowRight') lightboxNext();
      if (e.key === '+' || e.key === '=') pvZoomStep(1);
      if (e.key === '-' || e.key === '_') pvZoomStep(-1);
      if (e.key === '0') pvSetZoom(1);
    }

    if ((e.ctrlKey || e.metaKey) && e.key === 'a' && state.filteredFiles.length > 0) {
      e.preventDefault();
      if (!state.isBulkMode) state.isBulkMode = true;
      selectAll();
    }
  });

  // Swipe through photos on touch screens. Ignored while zoomed in, where the
  // same gesture belongs to panning the image.
  (function () {
    var stage = $('lb-stage');
    if (!stage) return;
    var sx = 0, sy = 0, tracking = false;
    stage.addEventListener('touchstart', function (e) {
      if (pvZoom !== 1 || e.touches.length !== 1) return;
      if (e.target.closest && e.target.closest('button')) return;
      sx = e.touches[0].clientX;
      sy = e.touches[0].clientY;
      tracking = true;
    }, { passive: true });
    stage.addEventListener('touchend', function (e) {
      if (!tracking) return;
      tracking = false;
      var t = e.changedTouches && e.changedTouches[0];
      if (!t) return;
      var dx = t.clientX - sx;
      var dy = t.clientY - sy;
      if (Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
      if (dx < 0) lightboxNext();
      else lightboxPrev();
    }, { passive: true });
  })();

  // Drag & drop
  setupDragDrop();
}

/* ─────────────────────────────────────────────────────────────
   INIT
   ───────────────────────────────────────────────────────────── */
function init() {
  applyThemeUI();
  updateLayoutUI();
  // Nama dan logo dipasang sebelum apa pun tampil, supaya tidak ada kedipan
  // teks bawaan di sidebar saat halaman dibuka.
  terapkanBrand();
  bindEvents();
  applyUploadCollapse(isUploadPanelCollapsed());

  // Optimistic preview if user already logged in previously
  var cachedFiles = getCachedFiles();
  if (cachedFiles && cachedFiles.length > 0) {
    state.files = cachedFiles;
    applyFilters();
    updateStorageInfo();
  }

  // Check auth status
  api('/api/auth/status')
    .then(function (data) {
      if (data.authenticated) {
        state.loggedIn = true;
        // Check if Telegram session is actually configured
        api('/api/settings/status')
          .then(function (s) {
            if (!s.configured) {
              state.setupNeeded = true;
              showSetupWizard();
            } else {
              showDashboard();
              loadFiles();
              restoreUploadQueue();
              checkConnection();
              setInterval(checkConnection, 30000);
            }
          })
          .catch(function () {
            showDashboard();
            loadFiles();
          });
      } else {
        // Not signed in to web session.
        showLoginGate();
        api('/api/settings/status')
          .then(function (s) { state.setupNeeded = !s.configured; })
          .catch(function () { /* gate is already up; treat as configured */ });
      }
    })
    .catch(function () {
      showLoginGate();
    });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}

})();
