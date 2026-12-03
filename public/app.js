(() => {
  'use strict';

  // =========================================================================
  // Utilidades
  // =========================================================================
  const $ = (id) => document.getElementById(id);
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const MAX_SECONDS = 30;
  const DEFAULT_SECONDS = 10;
  const MIN_SECONDS = 0.3;
  const MAX_UPLOAD_BYTES = 80 * 1024 * 1024;

  const state = {
    mode: 'video', // 'video' | 'image-audio' | 'anim-audio'
    fit: 'contain',
    sync: 'loop',
    visual: { file: null, url: null, probe: null, isImage: false, probing: false },
    audio: { file: null, url: null, probe: null, probing: false },
    titleAuto: true,
    library: [],
    active: null,
    chats: [],
    target: null,
    wa: { phase: 'disconnected' },
    settings: {},
    logs: [],
    ffmpegOk: true,
    build: null,
    sending: false,
    initialized: false,
    rec: null
  };

  const round1 = (v) => Math.round(Number(v) * 10) / 10;
  const fmtSec = (s) => `${round1(s).toFixed(1).replace('.', ',')} s`;
  const fmtClock = (s) => {
    const t = Math.max(0, Math.round(Number(s) || 0));
    return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
  };
  const fmtKb = (bytes) => (Number.isFinite(bytes) ? `${Math.max(1, Math.round(bytes / 1024))} KB` : '—');
  const fmtSize = (bytes) =>
    bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1).replace('.', ',')} MB` : fmtKb(bytes);
  const baseName = (name) => String(name || '').replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim().slice(0, 60);

  function relTime(ts) {
    if (!ts) return '';
    const diff = Date.now() - ts;
    const min = Math.round(diff / 60000);
    if (min < 1) return 'ahora mismo';
    if (min < 60) return `hace ${min} min`;
    const h = Math.round(min / 60);
    if (h < 24) return `hace ${h} h`;
    const d = Math.round(h / 24);
    if (d === 1) return 'ayer';
    if (d < 7) return `hace ${d} días`;
    return new Date(ts).toLocaleDateString('es-ES', { day: 'numeric', month: 'short', year: 'numeric' });
  }

  function icon(name, cls = 'icon') {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', cls);
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS(SVG_NS, 'use');
    use.setAttribute('href', `#i-${name}`);
    svg.appendChild(use);
    return svg;
  }

  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'className') node.className = v;
      else if (k === 'textContent') node.textContent = v;
      else if (k === 'dataset') Object.assign(node.dataset, v);
      else if (k === 'style') node.setAttribute('style', v);
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat()) {
      if (c === null || c === undefined || c === false) continue;
      node.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return node;
  }

  function randomId() {
    if (window.crypto?.randomUUID) return window.crypto.randomUUID().replace(/-/g, '');
    return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  }

  function hueFor(text) {
    let h = 0;
    for (const ch of String(text)) h = (h * 31 + ch.codePointAt(0)) % 360;
    return h;
  }

  function initials(name) {
    const words = String(name || '').replace(/[^\p{L}\p{N}\s]/gu, ' ').trim().split(/\s+/).filter(Boolean);
    if (!words.length) return '#';
    return (words[0][0] + (words.length > 1 ? words[words.length - 1][0] : '')).toUpperCase();
  }

  // ---------- Avisos ----------
  function toast(message, type = 'ok') {
    const node = el('div', { className: `toast${type === 'err' ? ' err' : ''}`, role: type === 'err' ? 'alert' : 'status' },
      icon(type === 'err' ? 'alert' : 'check'),
      el('span', { textContent: message })
    );
    $('toasts').appendChild(node);
    while ($('toasts').children.length > 4) $('toasts').firstElementChild.remove();
    setTimeout(() => {
      node.classList.add('out');
      setTimeout(() => node.remove(), 220);
    }, type === 'err' ? 6500 : 3800);
  }

  function showNotice(node, { type = 'info', text, action = null }) {
    const iconName = { info: 'info', warn: 'alert', error: 'alert', ok: 'check' }[type] || 'info';
    node.className = `notice notice-${type}`;
    node.replaceChildren(icon(iconName), el('div', { className: 'notice-body', textContent: text }));
    if (action) {
      node.appendChild(el('button', { type: 'button', className: 'btn btn-soft btn-sm', textContent: action.label, onclick: action.onClick }));
    }
    node.classList.remove('hidden');
  }

  function hideNotice(node) {
    node.classList.add('hidden');
    node.replaceChildren();
  }

  function setBusy(button, busy, busyText) {
    if (busy) {
      if (!button._saved) button._saved = [...button.childNodes];
      button.replaceChildren(el('span', { className: 'spinner' }), el('span', { textContent: busyText }));
      button.classList.add('is-busy');
      button.disabled = true;
    } else if (button._saved) {
      button.replaceChildren(...button._saved);
      button._saved = null;
      button.classList.remove('is-busy');
      button.disabled = false;
    }
  }

  // ---------- API ----------
  async function api(url, opts = {}) {
    const res = await fetch(url, opts);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Error HTTP ${res.status}`);
    return data;
  }
  const postJson = (url, body = {}, method = 'POST') =>
    api(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  // =========================================================================
  // Tema claro / oscuro
  // =========================================================================
  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme;
    $('themeIcon').setAttribute('href', theme === 'dark' ? '#i-sun' : '#i-moon');
  }
  $('btnTheme').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    try {
      localStorage.setItem('soundstick-theme', next);
    } catch {
      // modo privado
    }
  });
  applyTheme(document.documentElement.dataset.theme === 'light' ? 'light' : 'dark');

  // =========================================================================
  // Diálogos
  // =========================================================================
  function openDialog(dialog) {
    if (!dialog.open) dialog.showModal();
  }
  document.querySelectorAll('dialog').forEach((dialog) => {
    dialog.addEventListener('click', (e) => {
      if (e.target === dialog) dialog.close(); // clic en el fondo
    });
    dialog.querySelectorAll('[data-close]').forEach((btn) => btn.addEventListener('click', () => dialog.close()));
  });

  function confirmAction({ title, text, ok = 'Eliminar' }) {
    return new Promise((resolve) => {
      const dialog = $('confirmDialog');
      $('confirmTitle').textContent = title;
      $('confirmText').textContent = text;
      $('confirmOk').textContent = ok;
      let result = false;
      const onOk = () => { result = true; dialog.close(); };
      const onCancel = () => dialog.close();
      const onClose = () => {
        $('confirmOk').removeEventListener('click', onOk);
        $('confirmCancel').removeEventListener('click', onCancel);
        resolve(result);
      };
      $('confirmOk').addEventListener('click', onOk);
      $('confirmCancel').addEventListener('click', onCancel);
      dialog.addEventListener('close', onClose, { once: true });
      dialog.showModal();
      $('confirmCancel').focus();
    });
  }

  // =========================================================================
  // Controles segmentados
  // =========================================================================
  function setSeg(container, value) {
    container.querySelectorAll('button[data-value]').forEach((b) => {
      const on = b.dataset.value === value;
      b.classList.toggle('active', on);
      b.setAttribute('aria-checked', String(on));
    });
  }
  function bindSeg(container, onChange) {
    container.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-value]');
      if (!b) return;
      setSeg(container, b.dataset.value);
      onChange(b.dataset.value);
    });
  }
  bindSeg($('fitSeg'), (v) => {
    state.fit = v;
    $('frameStage').dataset.fit = v;
  });
  bindSeg($('syncSeg'), (v) => {
    state.sync = v;
  });

  // =========================================================================
  // Recortador (línea de tiempo con asas arrastrables)
  // =========================================================================
  function createTrimmer(root) {
    const q = (k) => root.querySelector(`[data-trim="${k}"]`);
    const startIn = q('start');
    const durIn = q('duration');
    const track = q('track');
    const sel = q('sel');
    const head = q('head');
    const summary = q('summary');
    const timeline = q('timeline');
    const actions = q('media-actions');

    let total = 0;
    let start = 0;
    let len = DEFAULT_SECONDS;
    let media = null;
    let stopAt = null;
    let raf = 0;
    let drag = null;

    function clamp() {
      start = Math.max(0, Number(start) || 0);
      len = Math.max(MIN_SECONDS, Math.min(MAX_SECONDS, Number(len) || DEFAULT_SECONDS));
      if (total > 0) {
        start = Math.min(start, Math.max(0, total - MIN_SECONDS));
        len = Math.min(len, Math.max(MIN_SECONDS, total - start));
      }
    }

    function render(syncInputs = true) {
      clamp();
      if (syncInputs) {
        startIn.value = String(round1(start));
        durIn.value = String(round1(len));
      }
      timeline.classList.toggle('hidden', !(total > 0));
      if (total > 0) {
        sel.style.left = `${(start / total) * 100}%`;
        sel.style.width = `${(len / total) * 100}%`;
        summary.textContent = `${fmtSec(start)} → ${fmtSec(start + len)} · ${fmtSec(len)}`;
      } else {
        summary.textContent = `Duración: ${fmtSec(len)}`;
      }
      if (total > 0 && len >= MAX_SECONDS - 0.05 && total > MAX_SECONDS) {
        summary.textContent += ' (máximo)';
      }
    }

    function updateHead() {
      if (!media || !(total > 0)) {
        head.classList.add('hidden');
        return;
      }
      head.classList.remove('hidden');
      head.style.left = `${Math.min(100, (media.currentTime / total) * 100)}%`;
    }

    function loop() {
      updateHead();
      if (media && stopAt !== null && media.currentTime >= stopAt) {
        media.pause();
        stopAt = null;
      }
      if (media && !media.paused) raf = requestAnimationFrame(loop);
    }

    const onPlay = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(loop);
    };
    const onPause = () => {
      cancelAnimationFrame(raf);
      updateHead();
    };
    const onSeek = () => updateHead();
    const onUserPlay = () => {
      // Si el usuario reproduce manualmente, no cortar al final del tramo
      if (!root._playingSegment) stopAt = null;
      root._playingSegment = false;
    };

    function setMedia(m) {
      if (media) {
        media.removeEventListener('play', onPlay);
        media.removeEventListener('play', onUserPlay);
        media.removeEventListener('pause', onPause);
        media.removeEventListener('seeked', onSeek);
        media.removeEventListener('timeupdate', onSeek);
      }
      media = m;
      stopAt = null;
      actions.classList.toggle('hidden', !m);
      if (m) {
        m.addEventListener('play', onUserPlay);
        m.addEventListener('play', onPlay);
        m.addEventListener('pause', onPause);
        m.addEventListener('seeked', onSeek);
        m.addEventListener('timeupdate', onSeek);
      }
      updateHead();
    }

    function setTotal(seconds) {
      total = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
      start = 0;
      len = total > 0 ? Math.min(DEFAULT_SECONDS, total) : DEFAULT_SECONDS;
      render();
      updateHead();
    }

    function seek(t) {
      if (!media) return;
      try {
        media.currentTime = Math.max(0, Math.min(total || t, t));
      } catch {
        // medio aún no listo
      }
    }

    const timeAt = (clientX) => {
      const r = track.getBoundingClientRect();
      return Math.min(1, Math.max(0, (clientX - r.left) / r.width)) * total;
    };

    track.addEventListener('pointerdown', (e) => {
      if (!(total > 0)) return;
      const t = timeAt(e.clientX);
      const handle = e.target.closest('.tl-handle');
      if (handle) drag = { type: handle.dataset.handle };
      else if (e.target.closest('.tl-sel')) drag = { type: 'move', offset: t - start };
      else {
        // Clic fuera de la selección: mover el tramo para que empiece ahí
        start = Math.min(t, Math.max(0, total - len));
        render();
        seek(start);
        return;
      }
      track.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    track.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const t = timeAt(e.clientX);
      if (drag.type === 'start') {
        const end = start + len;
        const next = Math.max(Math.max(0, end - MAX_SECONDS), Math.min(t, end - MIN_SECONDS));
        len = end - next;
        start = next;
        render();
        seek(start);
      } else if (drag.type === 'end') {
        len = Math.max(MIN_SECONDS, Math.min(MAX_SECONDS, t - start));
        render();
        seek(start + len);
      } else {
        start = Math.max(0, Math.min(total - len, t - drag.offset));
        render();
        seek(start);
      }
    });
    const endDrag = () => {
      drag = null;
    };
    track.addEventListener('pointerup', endDrag);
    track.addEventListener('pointercancel', endDrag);

    startIn.addEventListener('input', () => {
      const v = Number(startIn.value);
      if (Number.isFinite(v)) {
        start = v;
        render(false);
      }
    });
    durIn.addEventListener('input', () => {
      const v = Number(durIn.value);
      if (Number.isFinite(v) && v > 0) {
        len = v;
        render(false);
      }
    });
    startIn.addEventListener('change', () => render());
    durIn.addEventListener('change', () => render());

    q('mark-start').addEventListener('click', () => {
      if (!media) return;
      const end = start + len;
      start = media.currentTime;
      len = end - start >= MIN_SECONDS ? end - start : len;
      render();
    });
    q('mark-end').addEventListener('click', () => {
      if (!media) return;
      const end = media.currentTime;
      if (end - start < MIN_SECONDS) {
        toast('El final tiene que ir después del inicio del tramo.', 'err');
        return;
      }
      len = end - start;
      render();
    });
    q('play').addEventListener('click', () => {
      if (!media) return;
      clamp();
      seek(start);
      stopAt = start + len;
      root._playingSegment = true;
      media.play().catch((err) => toast(`No se pudo reproducir: ${err.message}`, 'err'));
    });

    render();
    return {
      setMedia,
      setTotal,
      get value() {
        clamp();
        return { start: round1(start), duration: round1(len) };
      },
      get hasTimeline() {
        return total > 0;
      }
    };
  }

  const visualTrimmer = createTrimmer($('visualTrim'));
  const audioTrimmer = createTrimmer($('audioTrim'));

  // =========================================================================
  // Modos del creador
  // =========================================================================
  const MODE_TEXT = {
    video: {
      label: 'Video',
      hint: 'MP4, MOV, WebM, MKV… con sonido (máx. 80 MB)',
      accept: 'video/*'
    },
    'image-audio': {
      label: 'Imagen',
      hint: 'PNG (admite transparencia), JPG, WebP…',
      accept: 'image/*'
    },
    'anim-audio': {
      label: 'Animación',
      hint: 'GIF, video o WebP animado (su sonido se ignora)',
      accept: 'video/*,image/gif,image/webp'
    }
  };

  function visualIsAnimated() {
    const v = state.visual;
    if (!v.file) return false;
    if (v.probe) return !v.probe.isStaticImage && v.probe.duration > 0;
    return !v.isImage || /gif|webp/i.test(v.file.type);
  }

  function setMode(mode) {
    if (!MODE_TEXT[mode]) return;
    state.mode = mode;
    document.querySelectorAll('.mode-card').forEach((card) => {
      const on = card.dataset.mode === mode;
      card.classList.toggle('active', on);
      card.setAttribute('aria-checked', String(on));
    });
    $('visualLabel').textContent = MODE_TEXT[mode].label;
    $('visualHint').textContent = MODE_TEXT[mode].hint;
    $('visualInput').accept = MODE_TEXT[mode].accept;
    $('srcVideo').muted = mode !== 'video';
    if (mode === 'video') stopRecording();
    updateCreatorVisibility();
  }

  document.querySelectorAll('.mode-card').forEach((card) => {
    card.addEventListener('click', () => setMode(card.dataset.mode));
  });

  function updateCreatorVisibility() {
    const usesAudio = state.mode !== 'video';
    $('audioBlock').classList.toggle('hidden', !usesAudio);
    const showSync = usesAudio && (state.visual.file ? visualIsAnimated() : state.mode === 'anim-audio');
    $('syncBlock').classList.toggle('hidden', !showSync);
    $('visualTrim').classList.toggle('hidden', !(state.visual.file && visualIsAnimated()));
    const audioReady = Boolean(state.audio.file && state.audio.probe?.hasAudio);
    $('audioTrim').classList.toggle('hidden', !audioReady);
    checkCompatibility();
  }

  function checkCompatibility() {
    const v = state.visual;
    const notice = $('visualNotice');
    if (!v.file || !v.probe) {
      if (!v.file) hideNotice(notice);
      return;
    }
    if (v.file.size > MAX_UPLOAD_BYTES) {
      showNotice(notice, { type: 'error', text: `El archivo pesa ${fmtSize(v.file.size)} y supera el límite de 80 MB.` });
      return;
    }
    if (state.mode === 'video' && v.probe.isStaticImage) {
      showNotice(notice, {
        type: 'warn',
        text: 'Es una imagen fija: para que suene necesita un audio aparte.',
        action: { label: 'Usar «Imagen + audio»', onClick: () => setMode('image-audio') }
      });
    } else if (state.mode === 'video' && !v.probe.hasAudio) {
      showNotice(notice, {
        type: 'warn',
        text: 'Este archivo no tiene sonido. Puedes ponerle otro audio o grabarlo con el micrófono.',
        action: { label: 'Añadir otro audio', onClick: () => setMode('anim-audio') }
      });
    } else {
      hideNotice(notice);
    }
  }

  // =========================================================================
  // Carga de archivos
  // =========================================================================
  async function probeFile(file) {
    const fd = new FormData();
    fd.append('file', file);
    const { info } = await api('/api/media/probe', { method: 'POST', body: fd });
    return info;
  }

  function describeProbe(info, file) {
    const parts = [];
    if (info.video?.width) parts.push(`${info.video.width}×${info.video.height}`);
    if (info.isStaticImage) parts.push('imagen fija');
    else if (info.duration > 0) parts.push(fmtSec(info.duration));
    if (!info.isStaticImage) parts.push(info.hasAudio ? 'con sonido' : 'sin sonido');
    parts.push(fmtSize(file.size));
    return parts.join(' · ');
  }

  async function loadVisual(file) {
    if (!file) return;
    if (state.visual.url) URL.revokeObjectURL(state.visual.url);
    const isImage = (file.type || '').startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|avif|heic)$/i.test(file.name || '');
    const url = URL.createObjectURL(file);
    state.visual = { file, url, probe: null, isImage, probing: true };

    $('visualDrop').classList.add('is-loaded');
    $('visualEmpty').classList.add('hidden');
    $('visualLoaded').classList.remove('hidden');
    $('visualFileName').textContent = file.name || 'archivo';
    $('visualMeta').textContent = `${fmtSize(file.size)} · analizando…`;
    $('visualFileIcon').setAttribute('href', isImage ? '#i-image' : '#i-film');
    hideNotice($('buildError'));

    const vid = $('srcVideo');
    const img = $('srcImage');
    if (isImage) {
      vid.pause();
      vid.removeAttribute('src');
      vid.load();
      vid.classList.add('hidden');
      img.src = url;
      img.classList.remove('hidden');
      visualTrimmer.setMedia(null);
    } else {
      img.removeAttribute('src');
      img.classList.add('hidden');
      vid.src = url;
      vid.muted = state.mode !== 'video';
      vid.classList.remove('hidden');
      visualTrimmer.setMedia(vid);
    }

    if (state.titleAuto || !$('stickerTitle').value.trim()) {
      $('stickerTitle').value = baseName(file.name);
      state.titleAuto = true;
    }
    visualTrimmer.setTotal(0);
    updateCreatorVisibility();

    try {
      const info = await probeFile(file);
      if (state.visual.file !== file) return; // se cambió mientras se analizaba
      state.visual.probe = info;
      $('visualMeta').textContent = describeProbe(info, file);
      visualTrimmer.setTotal(!info.isStaticImage && info.duration > 0 ? info.duration : 0);
    } catch (err) {
      if (state.visual.file !== file) return;
      $('visualMeta').textContent = `${fmtSize(file.size)} · no se pudo analizar`;
      showNotice($('visualNotice'), { type: 'error', text: err.message });
    } finally {
      if (state.visual.file === file) {
        state.visual.probing = false;
        updateCreatorVisibility();
      }
    }
  }

  function clearVisual() {
    if (state.visual.url) URL.revokeObjectURL(state.visual.url);
    state.visual = { file: null, url: null, probe: null, isImage: false, probing: false };
    const vid = $('srcVideo');
    vid.pause();
    vid.removeAttribute('src');
    vid.load();
    $('srcImage').removeAttribute('src');
    $('visualInput').value = '';
    $('visualDrop').classList.remove('is-loaded');
    $('visualEmpty').classList.remove('hidden');
    $('visualLoaded').classList.add('hidden');
    visualTrimmer.setMedia(null);
    visualTrimmer.setTotal(0);
    if (state.titleAuto) $('stickerTitle').value = '';
    hideNotice($('visualNotice'));
    updateCreatorVisibility();
  }

  async function loadAudio(file) {
    if (!file) return;
    if (state.audio.url) URL.revokeObjectURL(state.audio.url);
    const url = URL.createObjectURL(file);
    state.audio = { file, url, probe: null, probing: true };

    $('audioDrop').classList.add('is-loaded');
    $('audioEmpty').classList.add('hidden');
    $('audioLoaded').classList.remove('hidden');
    $('srcAudio').src = url;
    $('audioFileName').textContent = file.name || 'audio';
    $('audioMeta').textContent = `${fmtSize(file.size)} · analizando…`;
    hideNotice($('audioNotice'));
    hideNotice($('buildError'));
    audioTrimmer.setMedia($('srcAudio'));
    audioTrimmer.setTotal(0);
    updateCreatorVisibility();

    try {
      const info = await probeFile(file);
      if (state.audio.file !== file) return;
      state.audio.probe = info;
      if (!info.hasAudio) {
        $('audioMeta').textContent = `${fmtSize(file.size)} · sin pista de audio`;
        showNotice($('audioNotice'), { type: 'error', text: 'Este archivo no contiene sonido. Elige otro.' });
        return;
      }
      const dur = info.audio?.duration || info.duration || 0;
      const codec = (info.audio?.codec || 'audio').toUpperCase();
      $('audioMeta').textContent = `${codec} · ${dur > 0 ? fmtSec(dur) : 'duración desconocida'} · ${fmtSize(file.size)}`;
      audioTrimmer.setTotal(dur);
    } catch (err) {
      if (state.audio.file !== file) return;
      $('audioMeta').textContent = `${fmtSize(file.size)} · no se pudo analizar`;
      showNotice($('audioNotice'), { type: 'error', text: err.message });
    } finally {
      if (state.audio.file === file) {
        state.audio.probing = false;
        updateCreatorVisibility();
      }
    }
  }

  function clearAudio() {
    if (state.audio.url) URL.revokeObjectURL(state.audio.url);
    state.audio = { file: null, url: null, probe: null, probing: false };
    const a = $('srcAudio');
    a.pause();
    a.removeAttribute('src');
    a.load();
    $('audioInput').value = '';
    $('audioDrop').classList.remove('is-loaded');
    $('audioEmpty').classList.remove('hidden');
    $('audioLoaded').classList.add('hidden');
    audioTrimmer.setMedia(null);
    audioTrimmer.setTotal(0);
    hideNotice($('audioNotice'));
    updateCreatorVisibility();
  }

  function bindDropzone(zone, input, onFile) {
    const openPicker = () => input.click();
    zone.addEventListener('click', (e) => {
      if (zone.classList.contains('is-loaded')) return;
      if (e.target.closest('button, video, audio, input, a')) return;
      openPicker();
    });
    zone.addEventListener('keydown', (e) => {
      if (e.target !== zone || zone.classList.contains('is-loaded')) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openPicker();
      }
    });
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      if (file) void onFile(file);
      input.value = '';
    });
    zone.addEventListener('dragover', (e) => {
      e.preventDefault();
      zone.classList.add('dragover');
    });
    zone.addEventListener('dragleave', (e) => {
      if (!zone.contains(e.relatedTarget)) zone.classList.remove('dragover');
    });
    zone.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      zone.classList.remove('dragover');
      hideDropOverlay();
      const file = e.dataTransfer?.files?.[0];
      if (file) void onFile(file);
    });
  }

  bindDropzone($('visualDrop'), $('visualInput'), (file) => routeFile(file, 'visual'));
  bindDropzone($('audioDrop'), $('audioInput'), (file) => loadAudio(file));
  $('btnChangeVisual').addEventListener('click', () => $('visualInput').click());
  $('btnClearVisual').addEventListener('click', clearVisual);
  $('btnChangeAudio').addEventListener('click', () => $('audioInput').click());
  $('btnClearAudio').addEventListener('click', clearAudio);
  $('stickerTitle').addEventListener('input', () => {
    state.titleAuto = !$('stickerTitle').value.trim();
  });

  function classifyFile(file) {
    const type = file.type || '';
    const name = file.name || '';
    if (type.startsWith('audio/') || /\.(mp3|wav|ogg|oga|opus|m4a|aac|flac|weba|wma)$/i.test(name)) return 'audio';
    if (type === 'image/gif' || /\.gif$/i.test(name)) return 'gif';
    if (type.startsWith('image/') || /\.(png|jpe?g|webp|bmp|avif|heic)$/i.test(name)) return 'image';
    if (type.startsWith('video/') || /\.(mp4|mov|webm|mkv|avi|m4v|3gp)$/i.test(name)) return 'video';
    return 'unknown';
  }

  /** Decide dónde va un archivo pegado o soltado y ajusta el modo si hace falta. */
  function routeFile(file, preferred = null) {
    const kind = classifyFile(file);
    if (kind === 'audio' && preferred !== 'visual') {
      if (state.mode === 'video') {
        setMode(state.visual.file && visualIsAnimated() ? 'anim-audio' : 'image-audio');
      }
      void loadAudio(file);
      return;
    }
    if (kind === 'image') {
      if (state.mode === 'video') setMode('image-audio');
    } else if (kind === 'gif') {
      if (state.mode !== 'anim-audio') setMode('anim-audio');
    } else if (kind === 'video') {
      if (state.mode === 'image-audio') setMode('anim-audio');
    } else if (kind === 'audio') {
      toast('Ese archivo es un audio: suéltalo en la zona de audio.', 'err');
      return;
    }
    void loadVisual(file);
  }

  // Pegar con Ctrl+V
  window.addEventListener('paste', (e) => {
    if (e.target.closest?.('input, textarea')) return;
    const item = [...(e.clipboardData?.items || [])].find((it) => it.kind === 'file');
    const file = item?.getAsFile();
    if (!file) return;
    e.preventDefault();
    routeFile(file);
  });

  // Arrastrar a cualquier parte de la ventana
  let dragDepth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  function hideDropOverlay() {
    dragDepth = 0;
    document.body.classList.remove('dragging');
    $('dropOverlay').classList.add('hidden');
  }
  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    dragDepth++;
    document.body.classList.add('dragging');
    $('dropOverlay').classList.remove('hidden');
  });
  window.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) hideDropOverlay();
  });
  window.addEventListener('dragover', (e) => {
    if (hasFiles(e)) e.preventDefault();
  });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    hideDropOverlay();
    const file = e.dataTransfer.files?.[0];
    if (file) routeFile(file);
  });

  // =========================================================================
  // Grabación con micrófono
  // =========================================================================
  async function startRecording() {
    if (state.rec) return;
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      toast('Este navegador no permite grabar desde el micrófono.', 'err');
      return;
    }
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      toast(`No se pudo acceder al micrófono: ${err.message}`, 'err');
      return;
    }
    const mimeType = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/webm'].find((t) => MediaRecorder.isTypeSupported(t)) || '';
    const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    const chunks = [];
    const startedAt = Date.now();

    // Medidor de nivel
    let audioCtx = null;
    let analyser = null;
    try {
      audioCtx = new AudioContext();
      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 512;
      audioCtx.createMediaStreamSource(stream).connect(analyser);
    } catch {
      analyser = null;
    }
    const samples = new Uint8Array(512);

    const rec = { recorder, stream, audioCtx, timer: 0, raf: 0 };
    state.rec = rec;

    recorder.ondataavailable = (ev) => {
      if (ev.data?.size > 0) chunks.push(ev.data);
    };
    recorder.onstop = () => {
      clearInterval(rec.timer);
      cancelAnimationFrame(rec.raf);
      stream.getTracks().forEach((t) => t.stop());
      audioCtx?.close().catch(() => {});
      state.rec = null;
      $('recorder').classList.add('hidden');
      $('btnRecord').disabled = false;
      const type = recorder.mimeType || 'audio/webm';
      const blob = new Blob(chunks, { type });
      if (blob.size < 200) {
        toast('La grabación está vacía. Inténtalo de nuevo.', 'err');
        return;
      }
      const ext = type.includes('ogg') ? 'ogg' : 'webm';
      const stamp = new Date().toLocaleTimeString('es-ES').replace(/:/g, '-');
      void loadAudio(new File([blob], `grabacion-${stamp}.${ext}`, { type }));
      toast('Grabación lista.');
    };

    recorder.start(200);
    $('btnRecord').disabled = true;
    $('recorder').classList.remove('hidden');
    rec.timer = setInterval(() => {
      const sec = (Date.now() - startedAt) / 1000;
      $('recTime').textContent = fmtSec(sec);
      if (sec >= MAX_SECONDS) stopRecording();
    }, 100);
    const meter = () => {
      if (analyser) {
        analyser.getByteTimeDomainData(samples);
        let peak = 0;
        for (const v of samples) peak = Math.max(peak, Math.abs(v - 128));
        $('recLevel').style.width = `${Math.min(100, (peak / 128) * 160)}%`;
      }
      rec.raf = requestAnimationFrame(meter);
    };
    meter();
  }

  function stopRecording() {
    if (state.rec?.recorder && state.rec.recorder.state !== 'inactive') {
      state.rec.recorder.stop();
    }
  }

  $('btnRecord').addEventListener('click', () => void startRecording());
  $('btnStopRecord').addEventListener('click', stopRecording);

  $('volume').addEventListener('input', () => {
    $('volumeOut').textContent = `${Math.round(Number($('volume').value) * 100)} %`;
  });

  // =========================================================================
  // Crear sticker
  // =========================================================================
  function validateBuild() {
    const v = state.visual;
    const a = state.audio;
    if (!state.ffmpegOk) return 'FFmpeg no está instalado. Instálalo y vuelve a abrir SoundStick Studio.';
    if (!v.file) return 'Primero elige un video, una imagen o un GIF.';
    if (v.file.size > MAX_UPLOAD_BYTES) return 'El archivo visual supera el límite de 80 MB.';
    if (v.probing) return 'Espera un momento: el archivo todavía se está analizando.';
    if (state.rec) return 'Termina la grabación antes de crear el sticker.';
    if (state.mode === 'video') {
      if (v.probe?.isStaticImage) return 'Una imagen fija necesita un audio aparte: usa el modo «Imagen + audio».';
      if (v.probe && !v.probe.hasAudio) return 'Este video no tiene sonido. Usa «GIF / video + otro audio» para ponerle uno.';
    } else {
      if (!a.file) return 'Añade un archivo de audio o graba uno con el micrófono.';
      if (a.file.size > MAX_UPLOAD_BYTES) return 'El audio supera el límite de 80 MB.';
      if (a.probing) return 'Espera un momento: el audio todavía se está analizando.';
      if (a.probe && !a.probe.hasAudio) return 'El archivo de audio elegido no tiene sonido.';
    }
    return null;
  }

  function setProgress(pct, label) {
    $('buildFill').style.width = `${Math.max(2, Math.min(100, pct))}%`;
    if (label) $('buildStage').textContent = label;
  }

  function setBuilding(on) {
    const btn = $('btnBuild');
    if (on) {
      setBusy(btn, true, 'Creando sticker…');
      $('buildProgress').classList.remove('hidden');
      setProgress(3, 'Subiendo archivos…');
      const started = Date.now();
      $('buildElapsed').textContent = '0 s';
      state.build.timer = setInterval(() => {
        $('buildElapsed').textContent = `${Math.round((Date.now() - started) / 1000)} s`;
      }, 500);
    } else {
      setBusy(btn, false);
      clearInterval(state.build?.timer);
      $('buildProgress').classList.add('hidden');
      state.build = null;
    }
  }

  $('buildForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (state.build) return;
    hideNotice($('buildError'));

    const problem = validateBuild();
    if (problem) {
      showNotice($('buildError'), { type: 'error', text: problem });
      return;
    }

    const progressId = randomId();
    state.build = { id: progressId, timer: 0 };
    setBuilding(true);

    const fd = new FormData();
    fd.append('visual', state.visual.file);
    if (state.mode !== 'video' && state.audio.file) fd.append('audio', state.audio.file);

    const opts = {
      progressId,
      title: $('stickerTitle').value.trim(),
      packName: $('packName').value.trim(),
      publisher: $('publisher').value.trim(),
      emoji: $('emoji').value.trim() || '🔊',
      fitMode: state.fit,
      volume: Number($('volume').value) || 1,
      stereo: $('stereo').checked,
      maxStickerKb: Number($('maxStickerKb').value) || 500
    };

    const animated = visualIsAnimated();
    const vt = visualTrimmer.value;
    if (state.mode === 'video') {
      if (animated) {
        opts.visualStartSec = vt.start;
        opts.visualDurationSec = vt.duration;
        opts.audioStartSec = vt.start;
        opts.audioDurationSec = vt.duration;
      }
      opts.syncMode = 'trim';
    } else {
      const at = audioTrimmer.value;
      opts.audioStartSec = at.start;
      opts.audioDurationSec = at.duration;
      if (animated) {
        opts.visualStartSec = vt.start;
        opts.visualDurationSec = vt.duration;
        opts.syncMode = state.sync;
      }
    }
    fd.append('options', JSON.stringify(opts));

    try {
      const { sticker } = await api('/api/stickers/build', { method: 'POST', body: fd });
      setProgress(100, '¡Listo!');
      if (!state.library.some((i) => i.id === sticker.id)) state.library.unshift(sticker);
      renderLibrary();
      selectSticker(sticker, { scroll: true });
      toast('¡Sticker creado! Tócalo en la vista previa para oírlo.');
    } catch (err) {
      showNotice($('buildError'), { type: 'error', text: err.message });
      toast(err.message, 'err');
    } finally {
      setTimeout(() => setBuilding(false), 350);
    }
  });

  // =========================================================================
  // Vista previa
  // =========================================================================
  function renderWaveform(levels) {
    const container = $('waveform');
    const list = Array.isArray(levels) && levels.length ? levels : new Array(64).fill(18);
    container.replaceChildren(
      ...list.map((v) => el('div', { className: 'bar', style: `height:${Math.max(10, Math.min(100, Number(v) || 0))}%` }))
    );
  }

  function chip(text, kind = '', iconName = null, title = null) {
    return el('span', { className: `chip${kind ? ` chip-${kind}` : ''}`, title }, iconName ? icon(iconName) : null, text);
  }

  function renderPreviewInfo() {
    const s = state.active;
    if (!s) return;
    $('previewTitle').textContent = s.title || s.id;
    $('previewTitle').title = s.title || s.id;
    $('previewDate').textContent = relTime(s.createdAt);
    const v = s.visual || {};
    const a = s.audio || {};
    const chips = [
      chip(`${v.width || 512}×${v.height || 512}`),
      chip(`WebP ${fmtKb(v.sizeBytes)}`),
      chip(v.fps ? `${v.fps} fps` : `${v.frames || 1} ${v.frames === 1 ? 'cuadro' : 'cuadros'}`),
      chip(`Opus ${a.kbps || 32} kbps ${a.channels === 2 ? 'estéreo' : 'mono'}`),
      chip(fmtSec(a.duration || a.seconds || 1)),
      chip(s.emojis?.join(' ') || s.emoji || '🔊')
    ];
    if (s.verified?.exifSoundSha256Match) {
      chips.push(chip('Audio vinculado', 'ok', 'check', 'El EXIF del WebP contiene el sound-sha256 del audio'));
    }
    if (s.verified && s.verified.webpUnderBudget === false) {
      chips.push(chip('Supera el peso elegido', 'warn', 'alert', 'El WebP pesa más que el límite configurado; prueba un tramo más corto'));
    }
    $('previewChips').replaceChildren(...chips);
  }

  function selectSticker(item, { scroll = false } = {}) {
    stopPreview();
    state.active = item || null;
    $('previewEmpty').classList.toggle('hidden', Boolean(item));
    $('previewActive').classList.toggle('hidden', !item);
    markSelectedCard();
    updateSendUI();
    if (!item) return;

    const v = item.createdAt || Date.now();
    $('previewImg').src = `/api/stickers/${item.id}/webp?v=${v}`;
    $('previewAudio').src = `/api/stickers/${item.id}/ogg?v=${v}`;
    $('dlWebp').href = `/api/stickers/${item.id}/webp?download=1`;
    $('dlOgg').href = `/api/stickers/${item.id}/ogg?download=1`;
    $('previewClock').textContent = new Date(item.createdAt || Date.now()).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
    $('waveTime').textContent = fmtClock(item.audio?.duration || item.audio?.seconds || 0);
    renderWaveform(item.audio?.waveform);
    renderPreviewInfo();

    if (scroll && window.matchMedia('(max-width: 1020px)').matches) {
      $('previewCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  let previewRaf = 0;
  function previewLoop() {
    const audio = $('previewAudio');
    const bars = $('waveform').children;
    const ratio = audio.duration ? audio.currentTime / audio.duration : 0;
    const lit = Math.round(ratio * bars.length);
    for (let i = 0; i < bars.length; i++) bars[i].classList.toggle('on', i < lit);
    $('waveTime').textContent = fmtClock(audio.currentTime);
    if (!audio.paused) previewRaf = requestAnimationFrame(previewLoop);
  }

  function setPlayingUI(playing) {
    $('previewBubble').classList.toggle('playing', playing);
    $('previewPlayIcon').setAttribute('href', playing ? '#i-pause' : '#i-play');
    $('btnPlayIcon').setAttribute('href', playing ? '#i-pause' : '#i-play');
    $('btnPlay').setAttribute('aria-label', playing ? 'Detener' : 'Reproducir');
  }

  function stopPreview() {
    const audio = $('previewAudio');
    if (!audio.paused) audio.pause();
    cancelAnimationFrame(previewRaf);
    setPlayingUI(false);
    for (const b of $('waveform').children) b.classList.remove('on');
    if (state.active) $('waveTime').textContent = fmtClock(state.active.audio?.duration || 0);
  }

  function togglePreview() {
    if (!state.active) return;
    const audio = $('previewAudio');
    if (!audio.paused) {
      stopPreview();
      audio.currentTime = 0;
      return;
    }
    // Reiniciar la animación a la vez que el audio
    $('previewImg').src = `/api/stickers/${state.active.id}/webp?v=${state.active.createdAt}&play=${Date.now()}`;
    audio.currentTime = 0;
    audio.play().catch((err) => toast(`No se pudo reproducir: ${err.message}`, 'err'));
  }

  $('previewBubble').addEventListener('click', togglePreview);
  $('btnPlay').addEventListener('click', togglePreview);
  $('previewAudio').addEventListener('play', () => {
    setPlayingUI(true);
    cancelAnimationFrame(previewRaf);
    previewRaf = requestAnimationFrame(previewLoop);
  });
  $('previewAudio').addEventListener('pause', () => setPlayingUI(false));
  $('previewAudio').addEventListener('ended', stopPreview);

  // ---------- Editar y eliminar ----------
  $('btnEdit').addEventListener('click', () => {
    const s = state.active;
    if (!s) return;
    $('editName').value = s.title || '';
    $('editEmoji').value = (s.emojis || [s.emoji || '🔊']).join('');
    $('editPack').value = s.packName || '';
    $('editPublisher').value = s.publisher || '';
    openDialog($('editDialog'));
    $('editName').focus();
  });

  $('editForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const s = state.active;
    if (!s) return;
    const btn = $('btnSaveEdit');
    setBusy(btn, true, 'Guardando…');
    try {
      const { sticker } = await postJson(
        `/api/stickers/${s.id}`,
        {
          title: $('editName').value,
          emoji: $('editEmoji').value,
          packName: $('editPack').value,
          publisher: $('editPublisher').value
        },
        'PATCH'
      );
      state.library = state.library.map((i) => (i.id === sticker.id ? sticker : i));
      if (state.active?.id === sticker.id) {
        state.active = sticker;
        renderPreviewInfo();
      }
      renderLibrary();
      $('editDialog').close();
      toast('Datos actualizados.');
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      setBusy(btn, false);
    }
  });

  async function deleteSticker(item) {
    const ok = await confirmAction({
      title: '¿Eliminar este sticker?',
      text: `«${item.title || item.id}» se borrará de la biblioteca de este ordenador. Los stickers que ya hayas enviado por WhatsApp no se ven afectados.`
    });
    if (!ok) return;
    try {
      await api(`/api/stickers/${item.id}`, { method: 'DELETE' });
      const idx = state.library.findIndex((i) => i.id === item.id);
      state.library = state.library.filter((i) => i.id !== item.id);
      if (state.active?.id === item.id) {
        selectSticker(state.library[Math.min(idx, state.library.length - 1)] || null);
      }
      renderLibrary();
      toast('Sticker eliminado.');
    } catch (err) {
      toast(err.message, 'err');
    }
  }
  $('btnDelete').addEventListener('click', () => state.active && deleteSticker(state.active));

  // =========================================================================
  // Envío por WhatsApp
  // =========================================================================
  function updateSendUI() {
    const connected = state.wa.phase === 'open';
    const hasSticker = Boolean(state.active);
    $('sendOffline').classList.toggle('hidden', connected);
    $('sendOnline').classList.toggle('hidden', !connected);

    if (!state.sending) {
      $('btnSendSelf').disabled = !hasSticker;
      $('btnSendTarget').disabled = !hasSticker || !state.target;
      $('sendTargetLabel').textContent = state.target ? `Enviar a ${state.target.label}` : 'Elige un chat';
    }

    const me = state.wa.me;
    $('sendSub').textContent = connected
      ? `Conectado como ${me?.name || (me?.phone ? `+${me.phone}` : 'tu cuenta')}`
      : 'Desde tu propia cuenta, como dispositivo vinculado';
    if (connected && !hasSticker) $('sendSub').textContent += ' · crea o elige un sticker';
  }

  async function sendTo(target, label, button) {
    if (!state.active) {
      toast('Crea o elige un sticker primero.', 'err');
      return;
    }
    state.sending = true;
    $('btnSendSelf').disabled = true;
    $('btnSendTarget').disabled = true;
    setBusy(button, true, 'Enviando…');
    showNotice($('sendStatus'), { type: 'info', text: `Subiendo el sticker y su audio a WhatsApp y enviándolo a ${label}…` });
    try {
      await postJson(`/api/stickers/${state.active.id}/send`, { target });
      showNotice($('sendStatus'), {
        type: 'ok',
        text: target === 'self'
          ? 'Enviado a tu chat «Tú». En el móvil, mantén pulsado el sticker y añádelo a favoritos.'
          : `Enviado a ${label}.`
      });
      toast(`Sticker enviado a ${label}.`);
    } catch (err) {
      showNotice($('sendStatus'), { type: 'error', text: err.message });
      toast(err.message, 'err');
    } finally {
      setBusy(button, false);
      state.sending = false;
      updateSendUI();
    }
  }

  $('btnSendSelf').addEventListener('click', () => sendTo('self', 'ti', $('btnSendSelf')));
  $('btnSendTarget').addEventListener('click', () => {
    if (state.target) sendTo(state.target.jid, state.target.label, $('btnSendTarget'));
  });

  function chatAvatar(c) {
    if (c.isSelf) return el('span', { className: 'avatar avatar-self' }, icon('star'));
    if (c.isPhone) return el('span', { className: 'avatar avatar-phone' }, icon('phone'));
    const style = `--hue:${hueFor(c.jid)}`;
    if (c.isGroup) return el('span', { className: 'avatar', style }, icon('users'));
    return el('span', { className: 'avatar', style, textContent: initials(c.displayName) });
  }

  function renderChats() {
    const list = $('chatList');
    const raw = $('chatSearch').value.trim();
    const query = raw.toLowerCase();
    const digits = raw.replace(/\D/g, '');

    let matches = state.chats;
    if (query) {
      matches = matches.filter(
        (c) =>
          (c.displayName || '').toLowerCase().includes(query) ||
          (digits.length >= 3 && (c.phone || '').includes(digits)) ||
          (c.jid || '').toLowerCase().includes(query)
      );
    }

    const items = [];
    const looksLikePhone = digits.length >= 7 && /^[+\d\s().-]+$/.test(raw);
    if (looksLikePhone && !matches.some((c) => c.phone === digits)) {
      items.push({ jid: digits, displayName: `+${digits}`, phone: digits, isPhone: true });
    }
    const LIMIT = 200;
    items.push(...matches.slice(0, LIMIT));

    if (!items.length) {
      list.replaceChildren(
        el('li', {
          className: 'chat-empty',
          textContent: query
            ? 'Sin resultados. Escribe un número con prefijo de país para enviarlo directamente.'
            : 'Aún no hay chats. Pulsa «Actualizar grupos» o escribe un número.'
        })
      );
    } else {
      list.replaceChildren(
        ...items.map((c) => {
          const selected = state.target?.jid === c.jid;
          const sub = c.isSelf
            ? 'Tu propio chat'
            : c.isPhone
              ? 'Enviar a este número'
              : c.isGroup
                ? 'Grupo'
                : c.phone
                  ? `+${c.phone}`
                  : 'Contacto';
          const label = c.isSelf ? 'ti' : c.displayName;
          return el('li', { role: 'presentation' },
            el('button', {
              type: 'button',
              className: 'chat-item',
              role: 'option',
              'aria-selected': String(selected),
              onclick: () => {
                state.target = { jid: c.jid, label };
                renderChats();
                updateSendUI();
              }
            },
            chatAvatar(c),
            el('span', { className: 'chat-item-text' },
              el('strong', { textContent: c.isSelf ? 'Tú (chat propio)' : c.displayName }),
              el('span', { textContent: sub })
            ),
            icon('check', 'icon check'))
          );
        })
      );
    }

    const total = state.chats.length;
    $('chatCount').textContent = query
      ? `${matches.length} de ${total} chats`
      : `${total} ${total === 1 ? 'chat' : 'chats'}${total > LIMIT ? ` · mostrando ${LIMIT}` : ''}`;
  }

  $('chatSearch').addEventListener('input', renderChats);

  $('btnRefreshGroups').addEventListener('click', async () => {
    const btn = $('btnRefreshGroups');
    setBusy(btn, true, 'Actualizando…');
    try {
      const { count, chats } = await api('/api/whatsapp/refresh-groups', { method: 'POST' });
      state.chats = chats || [];
      renderChats();
      toast(`${count} ${count === 1 ? 'grupo sincronizado' : 'grupos sincronizados'}.`);
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      setBusy(btn, false);
    }
  });

  // =========================================================================
  // Cuenta de WhatsApp (vinculación)
  // =========================================================================
  const PHASE_LABEL = {
    open: 'Conectado',
    connecting: 'Conectando…',
    qr: 'Esperando vinculación',
    logged_out: 'Sesión cerrada',
    replaced: 'Abierto en otro sitio',
    disconnected: 'Vincular WhatsApp'
  };

  function renderWhatsApp(wa) {
    const prevPhase = state.wa.phase;
    state.wa = wa || { phase: 'disconnected' };
    const phase = state.wa.phase || 'disconnected';
    const me = state.wa.me || {};
    const myName = me.name || (me.phone ? `+${me.phone}` : 'WhatsApp');

    $('waChip').dataset.phase = phase;
    $('waChipText').textContent = phase === 'open' ? myName : PHASE_LABEL[phase] || phase;
    $('waChip').title = phase === 'open' ? `Conectado como ${myName}` : 'Cuenta de WhatsApp';

    const connected = phase === 'open';
    $('waOnline').classList.toggle('hidden', !connected);
    $('waOffline').classList.toggle('hidden', connected);
    if (connected) {
      $('waName').textContent = myName;
      $('waPhone').textContent = me.phone ? `+${me.phone}` : '';
      $('waAvatar').textContent = initials(me.name || me.phone);
      $('waAvatar').style.setProperty('--hue', hueFor(me.id || myName));
    }

    const showQr = phase === 'qr' && state.wa.qrDataUrl;
    $('qrImage').classList.toggle('hidden', !showQr);
    if (showQr) $('qrImage').src = state.wa.qrDataUrl;
    $('qrLoading').classList.toggle('hidden', !(phase === 'connecting' || (phase === 'qr' && !showQr)));
    $('qrPlaceholder').classList.toggle('hidden', ['qr', 'connecting', 'open'].includes(phase));
    const connectLabel = { logged_out: 'Volver a vincular', replaced: 'Usar aquí de nuevo' }[phase] || 'Mostrar código QR';
    $('btnWaConnect').lastChild.textContent = ` ${connectLabel}`;

    if (state.wa.lastError && !connected) {
      showNotice($('waError'), { type: phase === 'connecting' ? 'warn' : 'error', text: state.wa.lastError });
    } else {
      hideNotice($('waError'));
    }

    if (Array.isArray(state.wa.logs)) {
      state.logs = state.wa.logs.slice();
      renderLogs();
    }

    if (state.initialized && prevPhase !== 'open' && connected) {
      toast(`WhatsApp conectado como ${myName}.`);
      if ($('waDialog').open) setTimeout(() => $('waDialog').close(), 900);
    }

    // Las tarjetas muestran «Enviármelo» solo con conexión: repintar únicamente si cambia
    if ((prevPhase === 'open') !== connected) renderLibrary();
    updateSendUI();
  }

  async function startConnection() {
    try {
      await api('/api/whatsapp/connect', { method: 'POST' });
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  function openWhatsAppDialog() {
    openDialog($('waDialog'));
    if (['disconnected', 'logged_out'].includes(state.wa.phase)) void startConnection();
  }

  $('waChip').addEventListener('click', openWhatsAppDialog);
  $('btnOpenLink').addEventListener('click', openWhatsAppDialog);
  $('btnWaConnect').addEventListener('click', () => void startConnection());

  document.querySelectorAll('#waDialog .tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('#waDialog .tab').forEach((t) => {
        const on = t === tab;
        t.classList.toggle('active', on);
        t.setAttribute('aria-selected', String(on));
      });
      document.querySelectorAll('#waDialog .tab-panel').forEach((p) => {
        p.classList.toggle('hidden', p.dataset.panel !== tab.dataset.tab);
      });
      if (tab.dataset.tab === 'code') $('pairingPhone').focus();
    });
  });

  $('btnPairingCode').addEventListener('click', async () => {
    const phone = $('pairingPhone').value.replace(/\D/g, '');
    if (phone.length < 7) {
      toast('Escribe tu número completo con el prefijo del país (sin «+»).', 'err');
      $('pairingPhone').focus();
      return;
    }
    const btn = $('btnPairingCode');
    setBusy(btn, true, 'Pidiendo código…');
    $('pairingResult').classList.add('hidden');
    try {
      const { code } = await postJson('/api/whatsapp/pairing-code', { phone });
      $('pairingCode').textContent = code;
      $('pairingResult').classList.remove('hidden');
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      setBusy(btn, false);
    }
  });
  $('pairingPhone').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      $('btnPairingCode').click();
    }
  });

  $('btnWaDisconnect').addEventListener('click', async () => {
    try {
      await api('/api/whatsapp/disconnect', { method: 'POST' });
      toast('Desconectado. Tu sesión sigue guardada para volver a conectar.');
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  $('btnWaLogout').addEventListener('click', async () => {
    const ok = await confirmAction({
      title: '¿Cerrar sesión de WhatsApp?',
      text: 'SoundStick Studio se desvinculará de tu cuenta y se borrará la sesión guardada en este ordenador. Para volver a usarlo tendrás que escanear el QR otra vez.',
      ok: 'Cerrar sesión'
    });
    if (!ok) return;
    try {
      await api('/api/whatsapp/logout', { method: 'POST' });
      state.target = null;
      toast('Sesión cerrada.');
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  // =========================================================================
  // Biblioteca
  // =========================================================================
  function markSelectedCard() {
    document.querySelectorAll('.lib-card').forEach((card) => {
      card.classList.toggle('selected', card.dataset.id === state.active?.id);
    });
  }

  function libraryCard(item) {
    const connected = state.wa.phase === 'open';
    const card = el('div', {
      className: `lib-card${state.active?.id === item.id ? ' selected' : ''}`,
      tabindex: '0',
      role: 'button',
      'aria-label': `Ver ${item.title || item.id}`,
      dataset: { id: item.id },
      onclick: () => selectSticker(item, { scroll: true }),
      onkeydown: (e) => {
        if (e.target === card && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault();
          selectSticker(item, { scroll: true });
        }
      }
    });

    const actions = el('div', { className: 'lib-actions' });
    if (connected) {
      actions.appendChild(
        el('button', {
          type: 'button',
          title: 'Enviármelo a mí',
          'aria-label': 'Enviármelo a mí',
          onclick: (e) => {
            e.stopPropagation();
            selectSticker(item);
            sendTo('self', 'ti', $('btnSendSelf'));
          }
        }, icon('send'))
      );
    }
    actions.appendChild(
      el('button', {
        type: 'button',
        className: 'danger',
        title: 'Eliminar',
        'aria-label': 'Eliminar sticker',
        onclick: (e) => {
          e.stopPropagation();
          deleteSticker(item);
        }
      }, icon('trash'))
    );

    card.append(
      el('div', { className: 'lib-thumb checkerboard' },
        el('img', { src: `/api/stickers/${item.id}/webp?v=${item.createdAt || 0}`, alt: '', loading: 'lazy', draggable: 'false' }),
        el('span', { className: 'lib-badge' }, icon('volume'), fmtSec(item.audio?.duration || item.audio?.seconds || 1)),
        actions
      ),
      el('div', { className: 'lib-body' },
        el('div', { className: 'lib-title', textContent: item.title || item.id, title: item.title || item.id }),
        el('div', { className: 'lib-meta', textContent: `${relTime(item.createdAt)} · ${fmtKb(item.visual?.sizeBytes)}` })
      )
    );
    return card;
  }

  function renderLibrary() {
    const query = $('libSearch').value.trim().toLowerCase();
    const items = query
      ? state.library.filter((i) =>
          [i.title, i.packName, i.publisher, i.emoji].some((f) => String(f || '').toLowerCase().includes(query))
        )
      : state.library;

    $('libCount').textContent = String(state.library.length);
    $('libraryGrid').replaceChildren(...items.map(libraryCard));
    const empty = items.length === 0;
    $('libraryEmpty').classList.toggle('hidden', !empty);
    if (empty) {
      $('libraryEmpty').firstElementChild.textContent = state.library.length
        ? `Ningún sticker coincide con «${$('libSearch').value.trim()}».`
        : 'Los stickers que crees aparecerán aquí para volver a enviarlos cuando quieras.';
    }
  }
  $('libSearch').addEventListener('input', renderLibrary);

  // =========================================================================
  // Ajustes y registro
  // =========================================================================
  function applySettings(cfg, { toCreator = true } = {}) {
    state.settings = cfg || {};
    if (toCreator) {
      $('packName').value = cfg.packName || '';
      $('publisher').value = cfg.publisher || '';
      $('emoji').value = cfg.emoji || '🔊';
      $('stereo').checked = Boolean(cfg.stereo);
      $('maxStickerKb').value = cfg.maxStickerKb || 500;
    }
  }

  function fillSettingsForm() {
    const cfg = state.settings;
    $('cfgPackName').value = cfg.packName || '';
    $('cfgPublisher').value = cfg.publisher || '';
    $('cfgEmoji').value = cfg.emoji || '🔊';
    $('cfgMaxKb').value = cfg.maxStickerKb || 500;
    $('cfgStereo').checked = Boolean(cfg.stereo);
    $('cfgAutoBot').checked = Boolean(cfg.autoBotSelfChat);
    $('cfgAutoBotCmd').value = cfg.autoBotCommand ?? '!sticker';
  }

  function renderLogs() {
    const box = $('activityLog');
    if (!state.logs.length) {
      box.textContent = 'Sin actividad todavía.';
      return;
    }
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 24;
    box.textContent = state.logs
      .map((l) => `[${new Date(l.ts).toLocaleTimeString('es-ES')}] ${l.level === 'info' ? '' : `${l.level.toUpperCase()}: `}${l.text}`)
      .join('\n');
    if (atBottom) box.scrollTop = box.scrollHeight;
  }

  $('btnSettings').addEventListener('click', () => {
    fillSettingsForm();
    $('settingsSaved').classList.add('hidden');
    openDialog($('settingsDialog'));
    renderLogs();
    $('activityLog').scrollTop = $('activityLog').scrollHeight;
  });

  $('btnSaveSettings').addEventListener('click', async () => {
    const btn = $('btnSaveSettings');
    setBusy(btn, true, 'Guardando…');
    try {
      const { settings } = await postJson('/api/settings', {
        packName: $('cfgPackName').value,
        publisher: $('cfgPublisher').value,
        emoji: $('cfgEmoji').value,
        maxStickerKb: Number($('cfgMaxKb').value) || 500,
        stereo: $('cfgStereo').checked,
        autoBotSelfChat: $('cfgAutoBot').checked,
        autoBotCommand: $('cfgAutoBotCmd').value
      });
      applySettings(settings);
      fillSettingsForm();
      $('settingsSaved').classList.remove('hidden');
      toast('Ajustes guardados.');
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      setBusy(btn, false);
    }
  });

  // =========================================================================
  // Inicio y eventos en tiempo real (SSE)
  // =========================================================================
  async function loadStatus({ first = false } = {}) {
    const status = await api('/api/status');
    state.ffmpegOk = Boolean(status.ffmpeg?.ok);
    $('ffmpegBanner').classList.toggle('hidden', state.ffmpegOk);
    if (status.version) {
      $('appVersion').textContent = `v${status.version}`;
      $('aboutVersion').textContent = `v${status.version}`;
    }
    applySettings(status.settings || {}, { toCreator: first });
    state.chats = status.chats || [];
    state.library = status.library || [];
    renderWhatsApp(status.whatsapp || {});
    renderChats();
    renderLibrary();
    if (first && state.library.length && !state.active) selectSticker(state.library[0]);
  }

  function connectEvents() {
    const events = new EventSource('/api/events');
    let lostTimer = 0;
    let lost = false;

    events.addEventListener('open', () => {
      clearTimeout(lostTimer);
      $('serverBanner').classList.add('hidden');
      if (lost) {
        lost = false;
        loadStatus().catch(() => {});
      }
    });
    events.addEventListener('error', () => {
      if (events.readyState === EventSource.OPEN) return;
      clearTimeout(lostTimer);
      lostTimer = setTimeout(() => {
        lost = true;
        $('serverBanner').classList.remove('hidden');
      }, 1500);
    });

    const on = (name, fn) =>
      events.addEventListener(name, (e) => {
        try {
          fn(JSON.parse(e.data));
        } catch {
          // ignorar eventos mal formados
        }
      });

    on('state', renderWhatsApp);
    on('chats', (chats) => {
      state.chats = Array.isArray(chats) ? chats : [];
      renderChats();
    });
    on('library', (items) => {
      state.library = Array.isArray(items) ? items : [];
      if (state.active) {
        const fresh = state.library.find((i) => i.id === state.active.id);
        if (fresh) {
          state.active = fresh;
          renderPreviewInfo();
        } else if (!state.build) {
          selectSticker(state.library[0] || null);
        }
      }
      renderLibrary();
    });
    on('log', (entry) => {
      state.logs.push(entry);
      if (state.logs.length > 150) state.logs.splice(0, state.logs.length - 150);
      if ($('settingsDialog').open) renderLogs();
    });
    on('progress', (p) => {
      if (state.build && p.id === state.build.id) setProgress(p.pct, p.label);
    });
  }

  async function init() {
    setMode('video');
    renderWaveform([]);
    try {
      await loadStatus({ first: true });
    } catch (err) {
      toast(`No se pudo cargar el estado inicial: ${err.message}`, 'err');
    }
    state.initialized = true;
    connectEvents();
  }

  void init();
})();
