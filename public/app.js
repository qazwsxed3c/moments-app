'use strict';

/* ============================================================
   «Лучшие моменты» — фронтенд (vanilla JS, без сборки, без библиотек)
   API-контракт сервера см. в ТЗ. Все пользовательские строки
   (имена файлов, названия, reasons) выводятся только через
   textContent / DOM-API либо через esc() — это исключает XSS.
   ============================================================ */

/* ---------- утилиты ---------- */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const SETTINGS_KEY = 'moments.settings.v1';
const SETTINGS_DEFAULTS = { clipLength: 15, count: 3, focus: 'balanced' };

const STAGE_TEXT = {
  audio: 'Анализируем звук…',
  scenes: 'Ищем смены сцен…',
  score: 'Подбираем фрагменты…',
};

/* геометрия таймлайна (viewBox 1000×240) */
const TL = { padL: 30, padR: 14, top: 22, bottom: 198 };

function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    return { ...SETTINGS_DEFAULTS, ...(raw ? JSON.parse(raw) : {}) };
  } catch (e) {
    return { ...SETTINGS_DEFAULTS };
  }
}

function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({
      clipLength: +$('#sel-clip-length').value,
      count: +$('#sel-count').value,
      focus: $('#sel-focus').value,
    }));
  } catch (e) { /* localStorage может быть недоступен */ }
}

/* HTML-экранирование (используется для toast; остальные строки — через textContent) */
function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

/* числа с запятой для русской локали */
function fmtNum(n, digits = 0) {
  return Number(n).toLocaleString('ru-RU', { maximumFractionDigits: digits });
}

function fmtMB(bytes) {
  return (bytes / 1048576).toLocaleString('ru-RU', { maximumFractionDigits: 1 });
}

/* м:сс или ч:мм:сс */
function formatTime(sec) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  sec = Math.floor(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

function round1(v) {
  return (Math.round(v * 10) / 10).toFixed(1);
}

/* ---------- состояние ---------- */
const state = {
  jobId: null,
  filename: '',
  meta: null,
  analysis: null,
  candidates: [],      /* локальная копия; правки не трогают исходный analysis */
  analyzing: false,
  analysisTimer: null,
  export: null,
  exportTimer: null,
  playingEnd: null,    /* автостоп воспроизведения фрагмента */
  manualCounter: 0,
};

/* ---------- DOM ---------- */
const player = $('#player');
const timelineSvg = $('#timeline');

const screens = {
  home: $('#screen-home'),
  upload: $('#screen-upload'),
  workspace: $('#screen-workspace'),
};

function showScreen(name) {
  Object.keys(screens).forEach((k) => screens[k].classList.toggle('hidden', k !== name));
}

function getDuration() {
  if (state.analysis && state.analysis.duration) return state.analysis.duration;
  if (state.meta && state.meta.duration) return state.meta.duration;
  return (player.duration && isFinite(player.duration)) ? player.duration : 0;
}

/* ---------- тосты ---------- */
function toast(msg, type = 'info') {
  const t = document.createElement('div');
  t.className = type === 'error' ? 'toast toast-error' : 'toast toast-info';
  t.innerHTML = esc(msg);
  $('#toasts').appendChild(t);
  setTimeout(() => {
    t.classList.add('out');
    setTimeout(() => t.remove(), 350);
  }, 4500);
}

/* ---------- API ---------- */
async function api(path, opts = {}) {
  const res = await fetch(path, opts);
  let data = null;
  try { data = await res.json(); } catch (e) { /* тело без JSON */ }
  if (!res.ok) {
    const err = new Error((data && data.error) || `Ошибка сервера (HTTP ${res.status})`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

/* ---------- таймеры и сброс ---------- */
function clearTimers() {
  clearInterval(state.analysisTimer);
  clearInterval(state.exportTimer);
  state.analysisTimer = null;
  state.exportTimer = null;
}

/* полный сброс: на главный экран */
function resetState(msg) {
  clearTimers();
  state.jobId = null;
  state.filename = '';
  state.meta = null;
  state.analysis = null;
  state.candidates = [];
  state.analyzing = false;
  state.export = null;
  state.playingEnd = null;
  player.pause();
  player.removeAttribute('src');
  player.load();
  $('#analysis-status').classList.add('hidden');
  $('#btn-analyze').disabled = false;
  $('#export-panel').classList.add('hidden');
  $('#candidates-skeleton').classList.add('hidden');
  timelineSvg.innerHTML = '';
  $('#timeline-labels').innerHTML = '';
  $('#player-time').textContent = '0:00 / 0:00';
  renderExportTray();
  showScreen('home');
  if (msg) toast(msg);
}

/* ---------- загрузка файла (XHR + прогресс) ---------- */
function setUploadProgress(pct) {
  $('#upload-bar').style.width = `${pct}%`;
  $('#upload-percent').textContent = `${pct}%`;
}

function uploadFile(file) {
  if (!file) return;
  showScreen('upload');
  setUploadProgress(0);
  $('#upload-title').textContent = `Загружаем «${file.name}»…`;
  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/upload');
  xhr.setRequestHeader('x-filename', encodeURIComponent(file.name));
  xhr.upload.onprogress = (e) => {
    if (e.lengthComputable) setUploadProgress(Math.round((e.loaded / e.total) * 100));
  };
  xhr.onload = () => {
    let data = null;
    try { data = JSON.parse(xhr.responseText); } catch (e) { /* пустое/битое тело */ }
    if (xhr.status >= 200 && xhr.status < 300 && data && data.jobId) {
      setUploadProgress(100);
      openJob(data);
    } else {
      showScreen('home');
      toast((data && data.error) || `Не удалось загрузить файл (HTTP ${xhr.status})`, 'error');
    }
  };
  xhr.onerror = () => {
    showScreen('home');
    toast('Не удалось отправить файл на сервер', 'error');
  };
  xhr.send(file);
}

/* ---------- загрузка по ссылке (сервер скачивает, фронт следит за прогрессом) ---------- */
async function uploadUrl(url) {
  if (!url) return;
  showScreen('upload');
  setUploadProgress(0);
  $('#upload-title').textContent = 'Скачиваем видео по ссылке…';
  let data;
  try {
    data = await api('/api/url', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    });
  } catch (e) {
    showScreen('home');
    toast(`Не удалось начать загрузку: ${e.message}`, 'error');
    return;
  }
  const id = data.jobId;
  const started = Date.now();
  const timer = setInterval(async () => {
    let job;
    try {
      job = await api(`/api/jobs/${encodeURIComponent(id)}`);
    } catch (e) {
      if (e.status === 404) {
        clearInterval(timer);
        showScreen('home');
        toast('Задание не найдено', 'error');
      }
      return; /* временная ошибка — пробуем дальше */
    }
    if (job.progress && isFinite(job.progress.percent)) {
      setUploadProgress(clamp(Math.round(job.progress.percent), 0, 99));
    }
    if (job.meta) {
      clearInterval(timer);
      setUploadProgress(100);
      openJob({ jobId: id, filename: job.filename, meta: job.meta });
    } else if (job.status === 'error') {
      clearInterval(timer);
      showScreen('home');
      toast(job.error || 'Не удалось скачать видео по ссылке', 'error');
    } else if (Date.now() - started > 30 * 60 * 1000) {
      clearInterval(timer);
      showScreen('home');
      toast('Скачивание заняло слишком много времени', 'error');
    }
  }, 1000);
}

/* ---------- открытие проекта ---------- */
function openJob(data) {
  state.jobId = data.jobId;
  state.filename = data.filename || '';
  state.meta = data.meta || null;
  state.analysis = null;
  state.candidates = [];
  state.export = null;
  state.playingEnd = null;
  renderHeader();
  renderTimeline();
  renderCandidates();
  renderExportTray();
  player.src = `/media/${encodeURIComponent(data.jobId)}`;
  player.load();
  showScreen('workspace');
  refreshJob();
}

async function refreshJob() {
  if (!state.jobId) return;
  try {
    const job = await api(`/api/jobs/${encodeURIComponent(state.jobId)}`);
    if (job.meta) {
      state.meta = job.meta;
      renderHeader();
      renderTimeline();
    }
    /* если сервер уже всё посчитал (или status:ready при открытии) */
    if (job.status === 'ready' && job.analysis && !state.candidates.length) {
      state.analysis = job.analysis;
      state.candidates = (job.analysis.candidates || []).map((c) => ({ ...c, selected: true, title: '' }));
      renderCandidates();
      renderTimeline();
    }
    if (job.status === 'error' && !state.analyzing) {
      toast(job.error || 'Проект в состоянии ошибки', 'error');
    }
  } catch (e) {
    if (e.status === 404) resetState('Проект не найден — начните заново');
    else toast(`Не удалось обновить статус: ${e.message}`, 'error');
  }
}

/* ---------- анализ ---------- */
async function startAnalysis() {
  if (!state.jobId || state.analyzing) return;
  saveSettings();
  const clipLength = +$('#sel-clip-length').value;
  const count = +$('#sel-count').value;
  const focus = $('#sel-focus').value;
  if (!isFinite(clipLength) || clipLength < 1 || clipLength > 86400) {
    toast('Длина клипа — число от 1 до 86400 секунд', 'error');
    return;
  }
  state.analyzing = true;
  state.analysis = null;
  state.candidates = [];
  renderCandidates();
  renderTimeline();
  setAnalysisUI(true);
  try {
    await api(`/api/jobs/${encodeURIComponent(state.jobId)}/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clipLength, count, focus }),
    });
    pollAnalysis();
  } catch (e) {
    state.analyzing = false;
    setAnalysisUI(false);
    if (e.status === 404) resetState('Проект не найден — начните заново');
    else toast(`Не удалось запустить анализ: ${e.message}`, 'error');
  }
}

function pollAnalysis() {
  clearInterval(state.analysisTimer);
  state.analysisTimer = setInterval(async () => {
    if (!state.jobId) { clearInterval(state.analysisTimer); return; }
    let job;
    try {
      job = await api(`/api/jobs/${encodeURIComponent(state.jobId)}`);
    } catch (e) {
      if (e.status === 404) { clearInterval(state.analysisTimer); resetState('Проект не найден — начните заново'); }
      return; /* временная сетевая ошибка — пробуем дальше */
    }
    if (job.progress) renderAnalysisProgress(job.progress);
    if (job.status === 'ready' && job.analysis) {
      clearInterval(state.analysisTimer);
      state.analyzing = false;
      state.analysis = job.analysis;
      state.candidates = (job.analysis.candidates || []).map((c) => ({ ...c, selected: true, title: '' }));
      setAnalysisUI(false);
      renderCandidates();
      renderTimeline();
      const n = state.candidates.length;
      toast(n ? `Найдено моментов: ${n}` : 'Ярких моментов не найдено — добавьте свой вручную', n ? 'info' : 'error');
      $('.candidates-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } else if (job.status === 'error') {
      clearInterval(state.analysisTimer);
      state.analyzing = false;
      setAnalysisUI(false);
      toast(job.error || 'Анализ завершился с ошибкой', 'error');
    }
  }, 1200);
}

function setAnalysisUI(on) {
  $('#analysis-status').classList.toggle('hidden', !on);
  $('#btn-analyze').disabled = on;
  if (on) {
    $('#analysis-text').textContent = 'Анализируем видео…';
    $('#analysis-percent').textContent = '0%';
    $('#analysis-bar').style.width = '0%';
  }
}

function renderAnalysisProgress(p) {
  const text = p.message || STAGE_TEXT[p.stage] || 'Анализируем видео…';
  let pct = Number(p && p.percent);
  if (isFinite(pct)) {
    if (pct > 0 && pct <= 1) pct *= 100; /* на случай, если сервер присылает доли */
    pct = clamp(Math.round(pct), 0, 100);
  } else {
    pct = 0;
  }
  $('#analysis-text').textContent = text;
  $('#analysis-percent').textContent = `${fmtNum(pct)}%`;
  $('#analysis-bar').style.width = `${pct}%`;
}

/* ---------- шапка (чипы метаданных) ---------- */
function renderHeader() {
  $('#ws-filename').textContent = state.filename || 'Видео';
  const chips = $('#ws-chips');
  chips.innerHTML = '';
  const m = state.meta;
  if (!m) return;
  const add = (text, cls) => {
    const s = document.createElement('span');
    s.className = `chip${cls ? ' ' + cls : ''}`;
    s.textContent = text;
    chips.appendChild(s);
  };
  if (isFinite(m.duration) && m.duration > 0) add(formatTime(m.duration));
  if (m.width && m.height) add(`${m.width}×${m.height}`);
  add(m.hasAudio ? 'Есть звук' : 'Без звука', m.hasAudio ? 'chip-ok' : 'chip-warn');
  if (m.sizeBytes) add(`${fmtMB(m.sizeBytes)} МБ`);
}

/* ---------- карточки кандидатов ---------- */
function renderCandidates() {
  const grid = $('#candidates-grid');
  grid.innerHTML = '';
  const empty = $('#candidates-empty');
  const skeleton = $('#candidates-skeleton');
  if (state.analyzing) {
    skeleton.classList.remove('hidden');
    grid.classList.add('hidden');
    empty.classList.add('hidden');
    return;
  }
  skeleton.classList.add('hidden');
  if (!state.candidates.length) {
    grid.classList.add('hidden');
    empty.classList.remove('hidden');
    empty.textContent = state.analysis
      ? 'Ярких моментов не нашлось — добавьте свой вручную.'
      : 'Нажмите «Найти лучшие моменты» или добавьте свой момент вручную.';
    return;
  }
  grid.classList.remove('hidden');
  empty.classList.add('hidden');
  state.candidates.forEach((c, i) => grid.appendChild(buildCandidateCard(c, i)));
}

function buildCandidateCard(c, i) {
  const dur = getDuration();
  const card = document.createElement('article');
  card.className = 'cand-card' + (c.selected ? ' cand-selected' : '');

  /* миниатюра (ленивая) */
  const thumb = document.createElement('img');
  thumb.className = 'cand-thumb';
  thumb.loading = 'lazy';
  thumb.decoding = 'async';
  thumb.alt = `Кадр момента №${i + 1}`;
  thumb.src = thumbUrl(c);
  thumb.addEventListener('error', () => {
    const ph = document.createElement('div');
    ph.className = 'thumb-ph';
    ph.textContent = '🎬';
    thumb.replaceWith(ph);
  });
  card.appendChild(thumb);

  const body = document.createElement('div');
  body.className = 'cand-body';

  /* номер + время + бейджи */
  const head = document.createElement('div');
  head.className = 'cand-head';
  const num = document.createElement('span');
  num.className = 'cand-num';
  num.textContent = `№${i + 1}`;
  const time = document.createElement('span');
  time.className = 'cand-time';
  time.textContent = `${formatTime(c.start)} – ${formatTime(c.end)}`;
  const badges = document.createElement('span');
  badges.className = 'cand-badges';
  const score = document.createElement('span');
  score.className = 'badge badge-score';
  const scorePct = c.scorePct != null ? c.scorePct : (c.score || 0) * 100;
  score.textContent = `${fmtNum(Math.round(scorePct))}%`;
  badges.appendChild(score);
  if (c.manual) {
    const mb = document.createElement('span');
    mb.className = 'badge badge-manual';
    mb.textContent = 'вручную';
    badges.appendChild(mb);
  }
  head.append(num, time, badges);
  body.appendChild(head);

  const durLine = document.createElement('div');
  durLine.className = 'cand-dur';
  durLine.textContent = `Длительность: ${formatTime(c.end - c.start)}`;
  body.appendChild(durLine);

  /* причины */
  if (c.reasons && c.reasons.length) {
    const reasons = document.createElement('div');
    reasons.className = 'reasons';
    c.reasons.slice(0, 4).forEach((r) => {
      const chip = document.createElement('span');
      chip.className = 'reason-chip';
      chip.textContent = r;
      reasons.appendChild(chip);
    });
    body.appendChild(reasons);
  }

  /* поля правки */
  const fields = document.createElement('div');
  fields.className = 'cand-fields';
  const mkField = (labelText, input, extraCls) => {
    const label = document.createElement('label');
    label.className = 'field field-sm' + (extraCls ? ' ' + extraCls : '');
    const span = document.createElement('span');
    span.textContent = labelText;
    label.append(span, input);
    return label;
  };
  const startIn = document.createElement('input');
  startIn.type = 'number';
  startIn.step = '0.5';
  startIn.min = '0';
  if (dur) startIn.max = String(dur);
  startIn.inputMode = 'decimal';
  startIn.className = 'cand-start';
  startIn.value = String(c.start);
  const endIn = document.createElement('input');
  endIn.type = 'number';
  endIn.step = '0.5';
  endIn.min = '0';
  if (dur) endIn.max = String(dur);
  endIn.inputMode = 'decimal';
  endIn.className = 'cand-end';
  endIn.value = String(c.end);
  const titleIn = document.createElement('input');
  titleIn.type = 'text';
  titleIn.maxLength = 80;
  titleIn.className = 'cand-title';
  titleIn.placeholder = 'Название (необязательно)';
  titleIn.value = c.title || '';
  fields.append(mkField('Начало, сек', startIn), mkField('Конец, сек', endIn));
  fields.appendChild(mkField('Название', titleIn, 'field-wide'));
  body.appendChild(fields);

  /* действия */
  const actions = document.createElement('div');
  actions.className = 'cand-actions';
  const takeLabel = document.createElement('label');
  takeLabel.className = 'take-label';
  const chk = document.createElement('input');
  chk.type = 'checkbox';
  chk.className = 'cand-check';
  chk.checked = !!c.selected;
  const takeText = document.createElement('span');
  takeText.textContent = 'взять';
  takeLabel.append(chk, takeText);
  const playBtn = document.createElement('button');
  playBtn.type = 'button';
  playBtn.className = 'btn btn-ghost btn-icon btn-play';
  playBtn.title = 'Воспроизвести фрагмент';
  playBtn.textContent = '▶';
  const delBtn = document.createElement('button');
  delBtn.type = 'button';
  delBtn.className = 'btn btn-ghost btn-icon btn-del';
  delBtn.title = 'Удалить из списка';
  delBtn.textContent = '✕';
  actions.append(takeLabel, playBtn, delBtn);
  body.appendChild(actions);

  card.appendChild(body);

  /* события карточки */
  const syncCardTime = () => {
    time.textContent = `${formatTime(c.start)} – ${formatTime(c.end)}`;
    durLine.textContent = `Длительность: ${formatTime(c.end - c.start)}`;
  };
  const refreshThumb = () => {
    const img = card.querySelector('.cand-thumb');
    if (img) img.src = thumbUrl(c);
  };
  chk.addEventListener('change', () => {
    c.selected = chk.checked;
    card.classList.toggle('cand-selected', chk.checked);
    renderExportTray();
  });
  startIn.addEventListener('change', () => {
    let v = parseFloat(startIn.value);
    if (!isFinite(v)) v = c.start;
    c.start = clamp(v, 0, dur || Infinity);
    if (c.end <= c.start) c.end = clamp(c.start + 0.5, 0, dur || Infinity);
    startIn.value = String(c.start);
    endIn.value = String(c.end);
    syncCardTime();
    refreshThumb();
    renderTimeline();
    renderExportTray();
  });
  endIn.addEventListener('change', () => {
    let v = parseFloat(endIn.value);
    if (!isFinite(v)) v = c.end;
    c.end = clamp(v, c.start + 0.5, dur || Infinity);
    endIn.value = String(c.end);
    syncCardTime();
    refreshThumb();
    renderTimeline();
    renderExportTray();
  });
  titleIn.addEventListener('input', () => { c.title = titleIn.value; });
  playBtn.addEventListener('click', () => playFragment(c));
  delBtn.addEventListener('click', () => {
    const idx = state.candidates.indexOf(c);
    if (idx !== -1) state.candidates.splice(idx, 1);
    renderCandidates();
    renderTimeline();
    renderExportTray();
    toast('Момент удалён из списка');
  });

  return card;
}

function thumbUrl(c) {
  const mid = (c.start + c.end) / 2;
  return `/api/jobs/${encodeURIComponent(state.jobId)}/thumb?t=${mid.toFixed(1)}&w=320`;
}

/* ---------- таймлайн ---------- */
function renderTimeline() {
  const svg = timelineSvg;
  const dur = getDuration() || 1;
  const plotL = TL.padL;
  const plotR = 1000 - TL.padR;
  const plotW = plotR - plotL;
  const top = TL.top;
  const bottom = TL.bottom;
  const x = (t) => plotL + clamp(t / dur, 0, 1) * plotW;
  const y = (s) => bottom - clamp(s || 0, 0, 1) * (bottom - top);

  const parts = [];
  parts.push(
    '<defs>' +
      '<linearGradient id="scoreGrad" x1="0" y1="0" x2="0" y2="1">' +
        '<stop offset="0" stop-color="#ffb454" stop-opacity="0.5"/>' +
        '<stop offset="1" stop-color="#ffb454" stop-opacity="0.03"/>' +
      '</linearGradient>' +
    '</defs>'
  );

  /* фоновая сетка: вертикали каждые 15 сек */
  let gstep = 15;
  if (dur / gstep > 600) gstep = 60; /* защита от тысяч линий на очень длинных видео */
  for (let t = 0; t <= dur; t += gstep) {
    const gx = x(t).toFixed(1);
    parts.push(`<line x1="${gx}" y1="${top}" x2="${gx}" y2="${bottom}" class="tl-grid"/>`);
  }
  /* горизонтали по уровням оценки */
  [0.25, 0.5, 0.75, 1].forEach((f) => {
    const hy = y(f).toFixed(1);
    parts.push(`<line x1="${plotL}" y1="${hy}" x2="${plotR}" y2="${hy}" class="tl-hgrid"/>`);
  });

  /* область + линия score (градиент акцентного цвета) */
  let bins = (state.analysis && state.analysis.bins) || [];
  const MAX_PTS = 3000;
  if (bins.length > MAX_PTS) {
    const k = Math.ceil(bins.length / MAX_PTS);
    bins = bins.filter((_, idx) => idx % k === 0);
  }
  if (bins.length) {
    const pts = bins.map((b) => `${x(b.t).toFixed(1)},${y(b.score).toFixed(1)}`).join(' ');
    const firstX = x(bins[0].t).toFixed(1);
    const lastX = x(bins[bins.length - 1].t).toFixed(1);
    parts.push(`<path d="M${firstX},${bottom} ${pts} L${lastX},${bottom} Z" class="tl-score"/>`);
    parts.push(`<polyline points="${pts}" class="tl-score-line"/>`);
  }

  /* метки смен сцен */
  const cuts = (state.analysis && state.analysis.cuts) || [];
  cuts.forEach((c) => {
    const cx = x(c.t).toFixed(1);
    parts.push(`<line x1="${cx}" y1="${top}" x2="${cx}" y2="${top + 18}" class="tl-cut"/>`);
  });

  /* полосы кандидатов (клик → seek к start) */
  state.candidates.forEach((c, i) => {
    const x0 = x(c.start);
    const x1 = x(c.end);
    const w = Math.max(2.5, x1 - x0);
    parts.push(
      `<rect data-cand="${i}" x="${x0.toFixed(1)}" y="${top + 34}" width="${w.toFixed(1)}" ` +
      `height="${(bottom - top - 42).toFixed(1)}" rx="5" class="tl-cand${c.manual ? ' tl-cand-manual' : ''}"/>`
    );
  });

  /* playhead-маркер */
  parts.push(
    `<g id="playhead" class="hidden">` +
      `<line y1="${top - 8}" y2="${bottom + 8}" class="tl-playhead"/>` +
      `<polygon points="-7,${top - 8} 7,${top - 8} 0,${top - 20}" class="tl-playhead-cap"/>` +
    `</g>`
  );

  svg.innerHTML = parts.join('');
  updatePlayhead();
  renderTimelineLabels(dur);
}

function renderTimelineLabels(dur) {
  const el = $('#timeline-labels');
  el.innerHTML = '';
  [0, 0.25, 0.5, 0.75, 1].forEach((f) => {
    const s = document.createElement('span');
    s.textContent = formatTime(dur * f);
    el.appendChild(s);
  });
}

function updatePlayhead() {
  const g = $('#playhead');
  if (!g) return;
  const dur = getDuration();
  const t = player.currentTime;
  if (!dur || !isFinite(t)) { g.classList.add('hidden'); return; }
  const x = TL.padL + clamp(t / dur, 0, 1) * (1000 - TL.padL - TL.padR);
  g.classList.remove('hidden');
  g.setAttribute('transform', `translate(${x.toFixed(1)},0)`);
}

timelineSvg.addEventListener('click', (e) => {
  const dur = getDuration();
  if (!dur) return;
  const candEl = e.target.closest('[data-cand]');
  if (candEl) {
    const c = state.candidates[+candEl.getAttribute('data-cand')];
    if (c) seekTo(c.start);
    return;
  }
  const rect = timelineSvg.getBoundingClientRect();
  if (!rect.width) return;
  const px = ((e.clientX - rect.left) / rect.width) * 1000;
  const t = ((px - TL.padL) / (1000 - TL.padL - TL.padR)) * dur;
  seekTo(t);
});

/* ---------- плеер ---------- */
function seekTo(t) {
  const dur = getDuration() || player.duration || 0;
  const v = clamp(t, 0, dur || Infinity);
  try { player.currentTime = v; } catch (e) { /* медиа ещё не готово */ }
  updatePlayerTime();
  updatePlayhead();
}

function updatePlayerTime() {
  const dur = player.duration && isFinite(player.duration) ? player.duration : getDuration();
  $('#player-time').textContent = `${formatTime(player.currentTime)} / ${formatTime(dur)}`;
}

player.addEventListener('timeupdate', () => {
  updatePlayerTime();
  updatePlayhead();
  /* автостоп фрагмента */
  if (state.playingEnd != null && player.currentTime >= state.playingEnd) {
    player.pause();
    state.playingEnd = null;
  }
});

player.addEventListener('loadedmetadata', () => {
  renderTimeline();
  updatePlayerTime();
});

function playFragment(c) {
  seekTo(c.start);
  state.playingEnd = c.end;
  const p = player.play();
  if (p && p.catch) p.catch(() => {});
}

/* ---------- экспорт ---------- */
function selectedCandidates() {
  return state.candidates.filter((c) => c.selected);
}

function renderExportTray() {
  const sel = selectedCandidates();
  const total = sel.reduce((s, c) => s + (c.end - c.start), 0);
  $('#export-summary').textContent = `Выбрано ${sel.length} · суммарно ${formatTime(total)}`;
  const fmt = $('#sel-format').value;
  const chk = $('#chk-copy');
  const copyDisabled = fmt !== 'original';
  chk.disabled = copyDisabled;
  if (copyDisabled) chk.checked = false;
  chk.closest('.checkbox-label').classList.toggle('disabled', copyDisabled);
  $('#copy-hint').classList.toggle('hidden', !copyDisabled);
  const exporting = !!(state.export && state.export.status === 'running');
  $('#btn-export').disabled = sel.length === 0 || exporting;
}

async function startExport() {
  const sel = selectedCandidates();
  if (!sel.length || !state.jobId) return;
  const format = $('#sel-format').value;
  const quality = $('#sel-quality').value;
  const useCopy = format === 'original' && $('#chk-copy').checked;
  const payload = {
    clips: sel.map((c, i) => ({
      start: c.start,
      end: c.end,
      title: String(c.title || '').trim() || `Момент ${i + 1}`,
    })),
    format,
    mode: useCopy ? 'copy' : 'encode',
    quality,
  };
  state.export = null;
  $('#btn-export').disabled = true;
  showExportPanel();
  setExportProgress(0, sel.length, 'Отправляем на экспорт…');
  try {
    const res = await api(`/api/jobs/${encodeURIComponent(state.jobId)}/export`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    pollExport(res.exportId);
  } catch (e) {
    hideExportPanel();
    renderExportTray();
    if (e.status === 404) resetState('Проект не найден — начните заново');
    else toast(`Не удалось запустить экспорт: ${e.message}`, 'error');
  }
}

function pollExport(exportId) {
  clearInterval(state.exportTimer);
  state.export = { id: exportId, status: 'running' };
  state.exportTimer = setInterval(async () => {
    if (!state.jobId) { clearInterval(state.exportTimer); return; }
    let res;
    try {
      res = await api(`/api/jobs/${encodeURIComponent(state.jobId)}/export/${encodeURIComponent(exportId)}`);
    } catch (e) {
      if (e.status === 404) { clearInterval(state.exportTimer); resetState('Проект не найден — начните заново'); }
      return;
    }
    if (res.progress) setExportProgress(res.progress.done, res.progress.total, res.progress.message || '');
    if (res.status === 'done') {
      clearInterval(state.exportTimer);
      state.export = res;
      renderExportDone(res);
      renderExportTray();
      toast('Экспорт завершён — файлы готовы к скачиванию');
      $('#export-panel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } else if (res.status === 'error') {
      clearInterval(state.exportTimer);
      state.export = res;
      $('#export-bar').style.width = '0%';
      $('#export-progress-text').textContent = res.error || 'Ошибка экспорта';
      toast(res.error || 'Экспорт завершился с ошибкой', 'error');
      renderExportTray();
    }
  }, 1500);
}

function showExportPanel() {
  $('#export-panel').classList.remove('hidden');
  $('#export-files').innerHTML = '';
  $('#export-zip').classList.add('hidden');
  $('#btn-new-project').classList.add('hidden');
  $('#export-progress-text').textContent = '';
  $('#export-bar').style.width = '0%';
}

function hideExportPanel() {
  $('#export-panel').classList.add('hidden');
}

function setExportProgress(done, total, message) {
  const d = isFinite(done) ? done : 0;
  const t = isFinite(total) ? total : 0;
  const pct = t > 0 ? Math.round((d / t) * 100) : 0;
  $('#export-bar').style.width = `${clamp(pct, 0, 100)}%`;
  $('#export-progress-text').textContent = message
    ? (t > 0 ? `${message} · ${d} из ${t}` : message)
    : `Обработано: ${d} из ${t}`;
}

function renderExportDone(res) {
  const filesBox = $('#export-files');
  filesBox.innerHTML = '';
  const files = res.files || [];
  const head = document.createElement('div');
  head.className = 'export-files-head';
  head.textContent = `Готово файлов: ${files.length}`;
  filesBox.appendChild(head);
  files.forEach((f) => {
    const a = document.createElement('a');
    a.className = 'file-row';
    a.href = f.url || '#';
    if (f.name) a.download = f.name;
    const name = document.createElement('span');
    name.className = 'file-name';
    name.textContent = f.name || 'клип';
    const meta = document.createElement('span');
    meta.className = 'file-meta';
    const bits = [];
    if (isFinite(f.duration)) bits.push(formatTime(f.duration));
    if (f.size) bits.push(`${fmtMB(f.size)} МБ`);
    meta.textContent = bits.join(' · ');
    a.append(name, meta);
    filesBox.appendChild(a);
  });
  const zip = $('#export-zip');
  if (res.zip) {
    zip.href = res.zip.url || '#';
    if (res.zip.name) zip.download = res.zip.name;
    zip.textContent = res.zip.size ? `Скачать ZIP (${fmtMB(res.zip.size)} МБ)` : 'Скачать ZIP';
    zip.classList.remove('hidden');
  } else {
    zip.classList.add('hidden');
  }
  $('#btn-new-project').classList.remove('hidden');
  $('#export-bar').style.width = '100%';
  $('#export-progress-text').textContent = 'Готово';
}

/* ---------- свой момент (модалка) ---------- */
function openManualModal(opts = {}) {
  const dur = getDuration();
  const t = player.currentTime || 0;
  const start = opts.start !== undefined ? opts.start : t;
  const end = opts.end !== undefined ? opts.end : Math.min(dur || start + 15, start + 15);
  let s = start;
  const e = end;
  if (e <= s) s = Math.max(0, e - 15);
  $('#manual-start').value = round1(s);
  $('#manual-end').value = round1(e);
  $('#manual-title').value = '';
  $('#modal-manual').classList.remove('hidden');
  $('#modal-manual').setAttribute('aria-hidden', 'false');
  setTimeout(() => $('#manual-start').focus(), 60);
}

function closeManualModal() {
  $('#modal-manual').classList.add('hidden');
  $('#modal-manual').setAttribute('aria-hidden', 'true');
}

function addManualMoment() {
  const dur = getDuration();
  let start = parseFloat($('#manual-start').value);
  let end = parseFloat($('#manual-end').value);
  const title = $('#manual-title').value.trim();
  if (!isFinite(start) || !isFinite(end)) {
    toast('Введите начало и конец фрагмента', 'error');
    return;
  }
  const maxV = dur || Infinity;
  start = clamp(start, 0, maxV);
  end = clamp(end, start + 0.5, maxV);
  if (end - start < 0.5) {
    toast('Конец должен быть позже начала', 'error');
    return;
  }
  state.manualCounter += 1;
  state.candidates.push({
    id: `manual-${Date.now()}-${state.manualCounter}`,
    start,
    end,
    score: 1,
    scorePct: 100,
    reasons: ['вручную'],
    manual: true,
    selected: true,
    title: title || `Мой момент ${state.manualCounter}`,
  });
  closeManualModal();
  renderCandidates();
  renderTimeline();
  renderExportTray();
  toast('Момент добавлен в список');
}

/* ---------- удаление проекта ---------- */
async function deleteJob(askFirst, doneMsg) {
  if (!state.jobId) { resetState(); return; }
  if (askFirst && !window.confirm('Удалить проект и видео с сервера?')) return;
  try {
    await api(`/api/jobs/${encodeURIComponent(state.jobId)}`, { method: 'DELETE' });
  } catch (e) { /* 404 и прочие ошибки — состояние всё равно сбрасываем */ }
  resetState(doneMsg);
}

/* ---------- демо ---------- */
async function createDemo() {
  const btn = $('#btn-demo');
  const prev = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Создаём демо…';
  try {
    const data = await api('/api/demo', { method: 'POST' });
    openJob(data);
  } catch (e) {
    toast(`Не удалось создать демо-видео: ${e.message}`, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = prev;
  }
}

/* ---------- события ---------- */
function bindEvents() {
  const dz = $('#drop-zone');
  const fileInput = $('#file-input');

  ['dragenter', 'dragover'].forEach((ev) => dz.addEventListener(ev, (e) => {
    e.preventDefault();
    dz.classList.add('dragover');
  }));
  ['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, (e) => {
    e.preventDefault();
    dz.classList.remove('dragover');
  }));
  dz.addEventListener('drop', (e) => {
    const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) uploadFile(f);
  });
  dz.addEventListener('click', () => fileInput.click());
  dz.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fileInput.click();
    }
  });
  fileInput.addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    if (f) uploadFile(f);
    e.target.value = '';
  });
  /* чтобы браузер не открыл файл при промахе мимо зоны */
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());

  $('#btn-demo').addEventListener('click', createDemo);

  const urlInput = $('#url-input');
  const urlBtn = $('#btn-url');
  const syncUrlBtn = () => { urlBtn.disabled = !urlInput.value.trim(); };
  urlInput.addEventListener('input', syncUrlBtn);
  syncUrlBtn();
  urlBtn.addEventListener('click', () => {
    const u = urlInput.value.trim();
    if (u) uploadUrl(u);
  });
  urlInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && urlInput.value.trim()) uploadUrl(urlInput.value.trim());
  });
  $('#btn-analyze').addEventListener('click', startAnalysis);
  $('#btn-other-video').addEventListener('click', async () => {
    if (window.confirm('Перейти к другому видео? Текущий проект будет удалён с сервера.')) {
      await deleteJob(false);
    }
  });
  $('#btn-delete-job').addEventListener('click', () => deleteJob(true, 'Проект удалён'));
  $('#btn-add-manual').addEventListener('click', () => openManualModal());
  $('#btn-set-start').addEventListener('click', () => openManualModal({ start: player.currentTime || 0 }));
  $('#btn-set-end').addEventListener('click', () => openManualModal({ end: player.currentTime || 0 }));
  $('#btn-manual-add').addEventListener('click', addManualMoment);
  $('#btn-manual-cancel').addEventListener('click', closeManualModal);
  $('#modal-manual .modal-backdrop').addEventListener('click', closeManualModal);
  $('#btn-export').addEventListener('click', startExport);
  $('#btn-new-project').addEventListener('click', () => resetState());
  $('#sel-format').addEventListener('change', renderExportTray);

  ['#sel-clip-length', '#sel-count', '#sel-focus'].forEach((sel) => {
    $(sel).addEventListener('change', saveSettings);
  });
  $('#sel-clip-length').addEventListener('input', saveSettings);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#modal-manual').classList.contains('hidden')) closeManualModal();
  });
}

/* ---------- старт ---------- */
function initSettings() {
  const s = loadSettings();
  $('#sel-clip-length').value = String(s.clipLength);
  $('#sel-count').value = String(s.count);
  $('#sel-focus').value = s.focus;
}

initSettings();
bindEvents();
renderExportTray();
showScreen('home');
