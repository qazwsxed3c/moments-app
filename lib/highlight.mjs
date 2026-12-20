// lib/highlight.mjs — чистые функции подсчёта «интересности» фрагментов. Без ffmpeg.
// Все входные/выходные данные — обычные объекты, легко тестируются.

const WEIGHTS = {
  balanced: { audio: 0.62, scene: 0.38 },
  audio: { audio: 0.85, scene: 0.15 },
  scenes: { audio: 0.30, scene: 0.70 },
};

function clamp01(x) {
  return Math.min(1, Math.max(0, x));
}

/** Скользящее среднее с радиусом radius (в индексах). */
function smooth(arr, radius) {
  const out = new Array(arr.length);
  for (let i = 0; i < arr.length; i++) {
    let sum = 0;
    let n = 0;
    for (let j = i - radius; j <= i + radius; j++) {
      if (j >= 0 && j < arr.length) { sum += arr[j]; n++; }
    }
    out[i] = n ? sum / n : 0;
  }
  return out;
}

/**
 * Пересчитывает аудио-отсчёты (шаг 0.25с) и смены сцен в бины binDuration (0.5с).
 * audio = 0.65*norm + 0.35*speech;
 * scene = min(1, 1.4 * smoothed(плотность смен сцен)), окно сглаживания 1.5с;
 * score = веса focus (balanced/audio/scenes), затем сглаживание score окном 3 бина.
 * Возвращает { bins: [{t, score, audio, scene, speech}], hasAudio }.
 */
export function buildScoreBins({ duration, binDuration = 0.5, audioBins = [], sceneCuts = [], focus = 'balanced' }) {
  const w = WEIGHTS[focus] || WEIGHTS.balanced;
  const n = Math.max(1, Math.ceil(duration / binDuration));

  const audioSum = new Array(n).fill(0);
  const speechSum = new Array(n).fill(0);
  const counts = new Array(n).fill(0);
  let hasAudio = false;

  for (const a of audioBins) {
    if (a.norm > 0.02) hasAudio = true;
    const idx = Math.floor(a.t / binDuration);
    if (idx >= 0 && idx < n) {
      audioSum[idx] += a.norm;
      speechSum[idx] += a.speech;
      counts[idx]++;
    }
  }

  const audioCombined = new Array(n).fill(0);
  const speech = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    if (counts[i] > 0) {
      audioCombined[i] = 0.65 * (audioSum[i] / counts[i]) + 0.35 * (speechSum[i] / counts[i]);
      speech[i] = speechSum[i] / counts[i];
    }
  }

  const density = new Array(n).fill(0);
  for (const c of sceneCuts) {
    const idx = Math.floor(c.t / binDuration);
    if (idx >= 0 && idx < n) density[idx]++;
  }

  // Окно сглаживания плотности сцен — 1.5с.
  const radius = Math.max(1, Math.round(1.5 / binDuration));
  const smoothedDensity = smooth(density, radius);
  const scene = smoothedDensity.map((d) => Math.min(1, 1.4 * d));

  let score = audioCombined.map((a, i) => clamp01(w.audio * a + w.scene * scene[i]));
  score = smooth(score, 3); // окно 3 бина

  const bins = [];
  for (let i = 0; i < n; i++) {
    bins.push({
      t: +(i * binDuration).toFixed(3),
      score: +score[i].toFixed(4),
      audio: +audioCombined[i].toFixed(4),
      scene: +scene[i].toFixed(4),
      speech: +speech[i].toFixed(4),
    });
  }
  return { bins, hasAudio };
}

/**
 * Выбирает count непересекающихся «лучших» окон.
 * minLen = max(6, round(clipLength*0.75)), maxLen = max(8, round(clipLength*1.25)), оба ≤ duration.
 * Оценка окна = mean(score) + 0.12*max(score) − silencePenalty (+0.03, если рядом сцен-кат в ±2с).
 * silencePenalty = hasAudio ? 0.30 * доля «тихих» бинов (audio<0.12 && speech<0.35) : 0.
 * Жадный отбор с зазором ≥ 2с; границы прищепляются к ближайшей смене сцены (±2.5с),
 * иначе к локальному минимуму audio; длина должна остаться в [minLen, maxLen].
 */
export function pickHighlights({
  duration,
  binDuration = 0.5, // eslint-disable-line no-unused-vars
  bins = [],
  cuts = [],
  hasAudio = false,
  clipLength = 20, clipMin, clipMax,
  count = 5,
  focus = 'balanced', // eslint-disable-line no-unused-vars
}) {
  let minLen = clipMin ?? Math.max(6, Math.round(clipLength * 0.75));
  let maxLen = clipMax ?? Math.max(8, Math.round(clipLength * 1.25));
  minLen = Math.min(minLen, duration);
  maxLen = Math.min(maxLen, duration);
  if (minLen > maxLen) minLen = maxLen;

  const sortedCuts = cuts.map((c) => c.t).sort((a, b) => a - b);
  const times = bins.map((b) => b.t);

  // Первый индекс с times[i] >= x (бинарный поиск).
  function idxGE(x) {
    let lo = 0;
    let hi = times.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (times[mid] >= x) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }

  // Считаем статистику окна [start, end) по бинам.
  const prefScore = new Float64Array(bins.length + 1);
  const prefSil = new Float64Array(bins.length + 1);
  for (let i = 0; i < bins.length; i++) {
    const b = bins[i];
    prefScore[i + 1] = prefScore[i] + b.score;
    prefSil[i + 1] = prefSil[i] + (b.audio < 0.12 && b.speech < 0.35 ? 1 : 0);
  }

  function makeCandidate(id, start, end) {
    const si = idxGE(start);
    const ei = idxGE(end);
    let sum = 0;
    let total = 0;
    let maxAudio = 0;
    let sumSpeech = 0;
    for (let i = si; i < ei; i++) {
      const b = bins[i];
      sum += b.score;
      total++;
      if (b.audio > maxAudio) maxAudio = b.audio;
      sumSpeech += b.speech;
    }
    const mean = total ? sum / total : 0;
    const score = clamp01(mean);
    const inside = sortedCuts.filter((t) => t >= start - 1e-9 && t <= end + 1e-9).length;
    const reasons = [];
    if (maxAudio > 0.65) reasons.push('яркий звук');
    if (total && sumSpeech / total > 0.6) reasons.push('много речи');
    if (inside >= 2) reasons.push('частая смена сцен');
    if (reasons.length === 0) reasons.push('сбалансированный фрагмент');
    return {
      id,
      start: +start.toFixed(3),
      end: +end.toFixed(3),
      duration: +(end - start).toFixed(3),
      score: +score.toFixed(4),
      scorePct: Math.round(score * 100),
      reasons,
    };
  }

  // Short video or no bins: return one bounded candidate.
  if (!bins.length || duration <= maxLen + 2) {
    const c = makeCandidate('c0', 0, Math.min(maxLen, Math.max(0, duration)));
    return { candidates: [c], windowCount: 0, skipped: 0 };
  }

  // Large inputs use a bounded search grid and logarithmic range maxima.
  const windows = [];
  let size = 1;
  while (size < bins.length) size *= 2;
  const maxima = new Float64Array(2 * size);
  bins.forEach((b, i) => { maxima[size + i] = b.score; });
  for (let i = size - 1; i > 0; i--) maxima[i] = Math.max(maxima[2 * i], maxima[2 * i + 1]);
  const maxScore = (l, r) => {
    let result = 0;
    for (l += size, r += size; l < r; l >>= 1, r >>= 1) {
      if (l & 1) result = Math.max(result, maxima[l++]);
      if (r & 1) result = Math.max(result, maxima[--r]);
    }
    return result;
  };
  const starts = Math.floor(duration - minLen) + 1, lengths = Math.floor(maxLen - minLen) + 1;
  const coarse = starts * lengths > 100000;
  const startStep = coarse ? Math.max(1, Math.ceil(starts / 1000)) : 1;
  const lengthStep = coarse ? Math.max(1, Math.ceil(lengths / 100)) : 1;
  for (let start = 0; start + minLen <= duration + 1e-9; start += startStep) {
    for (let len = minLen; len <= maxLen; len += lengthStep) {
      const end = start + len;
      if (end > duration + 1e-9) break;
      const si = idxGE(start);
      const ei = idxGE(end);
      if (ei <= si) continue;
      const max = maxScore(si, ei);
      const total = ei - si;
      const mean = (prefScore[ei] - prefScore[si]) / total;
      const silenceRatio = (prefSil[ei] - prefSil[si]) / total;
      let score = mean + 0.12 * max;
      if (hasAudio) score -= 0.30 * silenceRatio;
      if (nearCut(start) || nearCut(end)) score += 0.03;
      windows.push({ start, end, score });
    }
  }
  const windowCount = windows.length;

  function nearCut(t) {
    const dist = 2;
    let lo = 0;
    let hi = sortedCuts.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (sortedCuts[mid] < t - dist) lo = mid + 1;
      else if (sortedCuts[mid] > t + dist) hi = mid - 1;
      else return true;
    }
    return false;
  }

  // Жадный выбор: сортировка по убыванию оценки, зазор ≥ 2с.
  windows.sort((a, b) => b.score - a.score || a.start - b.start);
  const accepted = [];
  for (const win of windows) {
    if (accepted.length >= count) break;
    let ok = true;
    for (const a of accepted) {
      if (win.start < a.end + 2 && win.end > a.start - 2) { ok = false; break; }
    }
    if (ok) accepted.push(win);
  }
  const skipped = windowCount - accepted.length;

  // Прищепка границы: ближайший scene cut в ±2.5с, иначе локальный минимум audio.
  function snapBoundary(t) {
    let bestCut = null;
    let bestD = Infinity;
    for (const ct of sortedCuts) {
      const d = Math.abs(ct - t);
      if (d <= 2.5 && d < bestD) { bestD = d; bestCut = ct; }
    }
    if (bestCut !== null) return bestCut;
    const lo = Math.max(0, t - 2.5);
    const hi = Math.min(duration, t + 2.5);
    let best = t;
    let bestVal = Infinity;
    for (const b of bins) {
      if (b.t >= lo - 1e-9 && b.t <= hi + 1e-9 && b.audio < bestVal) {
        bestVal = b.audio;
        best = b.t;
      }
    }
    return best;
  }

  // Прищепка границ с сохранением зазора ≥ 2с между соседями:
  // проходим по времени, ограничиваем start предыдущим окончательным end+2,
  // а end — следующим исходным start-2; при нарушении длины откатываем окно.
  const byTime = [...accepted].sort((a, b) => a.start - b.start);
  const finalBounds = new Map();
  for (let i = 0; i < byTime.length; i++) {
    const win = byTime[i];
    let s = snapBoundary(win.start);
    let e = snapBoundary(win.end);
    s = Math.max(0, s);
    if (i > 0) s = Math.max(s, finalBounds.get(byTime[i - 1]).end + 2);
    if (i < byTime.length - 1) e = Math.min(e, byTime[i + 1].start - 2);
    e = Math.min(duration, e);
    if (e - s < minLen - 1e-9 || e - s > maxLen + 1e-9) {
      s = win.start;
      e = win.end;
    }
    finalBounds.set(win, { start: s, end: e });
  }

  const candidates = [];
  for (const win of accepted) {
    const b = finalBounds.get(win);
    candidates.push({ start: b.start, end: b.end });
  }

  // Лучшие — первыми (порядок принятия жадным алгоритмом).
  const out = candidates.map((c, i) => makeCandidate(`c${i}`, c.start, c.end));
  return { candidates: out, windowCount, skipped };
}
