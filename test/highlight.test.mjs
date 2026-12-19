// test/highlight.test.mjs — чистые тесты lib/highlight.mjs (без ffmpeg).
// Запуск: node test/highlight.test.mjs
import assert from 'node:assert/strict';
import { buildScoreBins, pickHighlights } from '../lib/highlight.mjs';

const STEP = 0.25;

/** Синтетические аудио-отсчёты с шагом 0.25с. regions: [{t0,t1,norm,speech}]. */
function makeAudio(duration, regions = []) {
  const bins = [];
  for (let t = 0; t < duration; t += STEP) {
    let norm = 0;
    let speech = 0;
    for (const r of regions) {
      if (t >= r.t0 && t < r.t1) {
        norm = r.norm;
        speech = r.speech !== undefined ? r.speech : r.norm > 0.3 ? 1 : 0;
        break;
      }
    }
    bins.push({ t: +t.toFixed(2), norm, speech });
  }
  return bins;
}

const overlap = (c, r) => Math.max(0, Math.min(c.end, r[1]) - Math.max(c.start, r[0]));

// 1. Бины строятся и сглаживаются.
{
  const duration = 30;
  const audioBins = makeAudio(duration, [{ t0: 5, t1: 15, norm: 1, speech: 1 }]);
  const cuts = [{ t: 5, score: 0.9 }, { t: 10, score: 0.9 }, { t: 15, score: 0.9 }];
  const res = buildScoreBins({ duration, binDuration: 0.5, audioBins, sceneCuts: cuts, focus: 'balanced' });
  assert.equal(res.hasAudio, true, 'hasAudio должен быть true');
  assert.equal(res.bins.length, 60, '30с → 60 бинов по 0.5с');
  for (const b of res.bins) {
    assert.ok(b.score >= 0 && b.score <= 1, 'score в [0,1]');
    assert.ok(b.audio >= 0 && b.audio <= 1, 'audio в [0,1]');
    assert.ok(b.scene >= 0 && b.scene <= 1, 'scene в [0,1]');
  }
  const loud = res.bins.find((b) => b.t === 10);
  const quiet = res.bins.find((b) => b.t === 1);
  assert.ok(loud.audio > 0.9, 'громкий бин: audio ~1');
  assert.ok(quiet.audio < 0.1, 'тихий бин: audio ~0');
  assert.ok(loud.score > quiet.score, 'score громкого региона выше тихого');
  assert.ok(loud.scene > quiet.scene, 'scene выше рядом со сменами сцен');
}

// 2. Два громких региона: L=15, count=3 → топ-2 кандидатов внутри регионов, тишина не выигрывает.
{
  const duration = 60;
  const audioBins = makeAudio(duration, [
    { t0: 5, t1: 15, norm: 1, speech: 1 },
    { t0: 35, t1: 45, norm: 1, speech: 1 },
  ]);
  const binsRes = buildScoreBins({ duration, binDuration: 0.5, audioBins, sceneCuts: [], focus: 'audio' });
  const res = pickHighlights({
    duration, binDuration: 0.5, bins: binsRes.bins, cuts: [], hasAudio: true,
    clipLength: 15, count: 3, focus: 'audio',
  });
  assert.equal(res.candidates.length, 3, 'должно быть 3 кандидата');
  assert.ok(res.windowCount > 0);
  assert.ok(res.skipped >= 0);
  assert.ok(overlap(res.candidates[0], [5, 15]) >= 4 || overlap(res.candidates[0], [35, 45]) >= 4, 'лучший кандидат — в громком регионе');
  assert.ok(overlap(res.candidates[1], [5, 15]) >= 4 || overlap(res.candidates[1], [35, 45]) >= 4, 'второй кандидат — в громком регионе');
  // Ни один из топ-2 не должен быть чистой тишиной.
  for (const c of res.candidates.slice(0, 2)) {
    let sum = 0;
    for (const b of binsRes.bins) {
      if (b.t >= c.start && b.t < c.end) sum += b.audio;
    }
    assert.ok(sum > 1, 'топ-кандидат не из чистой тишины');
  }
}

// 3. Видео без звука: выбор по сценам.
{
  const duration = 30;
  const audioBins = makeAudio(duration, []);
  const cuts = [];
  for (const t of [8, 8.5, 9, 9.5, 10, 20, 21, 22]) cuts.push({ t, score: 0.8 });
  const binsRes = buildScoreBins({ duration, binDuration: 0.5, audioBins, sceneCuts: cuts, focus: 'scenes' });
  const res = pickHighlights({
    duration, binDuration: 0.5, bins: binsRes.bins, cuts, hasAudio: false,
    clipLength: 8, count: 2, focus: 'scenes',
  });
  assert.equal(res.candidates.length, 2);
  for (const c of res.candidates) {
    const inside = cuts.filter((k) => k.t >= c.start - 1e-9 && k.t <= c.end + 1e-9).length;
    assert.ok(inside >= 2, `кандидат при focus=scenes содержит смены сцен (получено ${inside})`);
  }
}

// 4. Короткое видео (8с) → один кандидат на весь ролик.
{
  const duration = 8;
  const audioBins = makeAudio(duration, [{ t0: 2, t1: 6, norm: 1, speech: 1 }]);
  const binsRes = buildScoreBins({ duration, binDuration: 0.5, audioBins, sceneCuts: [], focus: 'balanced' });
  const res = pickHighlights({
    duration, binDuration: 0.5, bins: binsRes.bins, cuts: [], hasAudio: true,
    clipLength: 20, count: 5, focus: 'balanced',
  });
  assert.equal(res.candidates.length, 1, 'короткое видео → 1 кандидат');
  assert.equal(res.candidates[0].start, 0);
  assert.equal(res.candidates[0].end, 8);
}

// 5. Кандидаты не пересекаются, зазор ≥ 2с.
{
  const duration = 120;
  const regions = [];
  for (let i = 0; i < 30; i++) {
    regions.push({ t0: i * 4, t1: i * 4 + 1.5, norm: ((i * 7) % 10) / 10, speech: i % 2 });
  }
  const audioBins = makeAudio(duration, regions);
  const binsRes = buildScoreBins({ duration, binDuration: 0.5, audioBins, sceneCuts: [], focus: 'balanced' });
  const res = pickHighlights({
    duration, binDuration: 0.5, bins: binsRes.bins, cuts: [], hasAudio: true,
    clipLength: 12, count: 8, focus: 'balanced',
  });
  assert.equal(res.candidates.length, 8);
  const sorted = [...res.candidates].sort((a, b) => a.start - b.start);
  for (let i = 1; i < sorted.length; i++) {
    assert.ok(sorted[i].start >= sorted[i - 1].end + 2 - 1e-6, `зазор ≥ 2с между кандидатами ${i - 1} и ${i}`);
  }
}

// 6. Прищепка границ к scene cut.
{
  const duration = 30;
  const audioBins = makeAudio(duration, [{ t0: 4, t1: 14, norm: 1, speech: 1 }]);
  const cuts = [{ t: 4.2, score: 0.9 }, { t: 13.8, score: 0.9 }];
  const binsRes = buildScoreBins({ duration, binDuration: 0.5, audioBins, sceneCuts: cuts, focus: 'audio' });
  const res = pickHighlights({
    duration, binDuration: 0.5, bins: binsRes.bins, cuts, hasAudio: true,
    clipLength: 10, count: 1, focus: 'audio',
  });
  assert.equal(res.candidates.length, 1);
  const c = res.candidates[0];
  assert.ok(Math.abs(c.start - 4.2) < 0.05, `старт прищеплён к cut 4.2 (получено ${c.start})`);
  assert.ok(Math.abs(c.end - 13.8) < 0.05, `конец прищеплён к cut 13.8 (получено ${c.end})`);
  assert.ok(c.duration >= 8 - 1e-9 && c.duration <= 13 + 1e-9, 'длина после прищепки в допустимом диапазоне');
}

// 7. Веса focus меняют выбор: audio → громкий регион, scenes → регион со сменами.
{
  const duration = 40;
  const audioBins = makeAudio(duration, [
    { t0: 5, t1: 15, norm: 0.9, speech: 1 },
    { t0: 25, t1: 35, norm: 0.4, speech: 0.5 },
  ]);
  const cuts = [];
  for (let t = 25; t <= 35; t += 1) cuts.push({ t, score: 0.7 });
  const binsA = buildScoreBins({ duration, binDuration: 0.5, audioBins, sceneCuts: cuts, focus: 'audio' });
  const binsS = buildScoreBins({ duration, binDuration: 0.5, audioBins, sceneCuts: cuts, focus: 'scenes' });
  const center = (c) => (c.start + c.end) / 2;
  const resA = pickHighlights({
    duration, binDuration: 0.5, bins: binsA.bins, cuts, hasAudio: true,
    clipLength: 12, count: 1, focus: 'audio',
  });
  const resS = pickHighlights({
    duration, binDuration: 0.5, bins: binsS.bins, cuts, hasAudio: true,
    clipLength: 12, count: 1, focus: 'scenes',
  });
  assert.ok(center(resA.candidates[0]) > 5 && center(resA.candidates[0]) < 15,
    `focus=audio выбирает громкий регион (центр ${center(resA.candidates[0]).toFixed(1)})`);
  assert.ok(center(resS.candidates[0]) > 25 && center(resS.candidates[0]) < 35,
    `focus=scenes выбирает регион со сменами (центр ${center(resS.candidates[0]).toFixed(1)})`);
}

// 8. count=1 → один лучший кандидат.
{
  const duration = 30;
  const audioBins = makeAudio(duration, [{ t0: 8, t1: 18, norm: 0.8, speech: 1 }]);
  const binsRes = buildScoreBins({ duration, binDuration: 0.5, audioBins, sceneCuts: [], focus: 'balanced' });
  const res = pickHighlights({
    duration, binDuration: 0.5, bins: binsRes.bins, cuts: [], hasAudio: true,
    clipLength: 10, count: 1, focus: 'balanced',
  });
  assert.equal(res.candidates.length, 1);
  const c = res.candidates[0];
  assert.equal(c.id, 'c0');
  assert.ok(c.score >= 0 && c.score <= 1, 'score в [0,1]');
  assert.equal(c.scorePct, Math.round(c.score * 100), 'scorePct = round(score*100)');
  assert.ok(Array.isArray(c.reasons) && c.reasons.length > 0, 'есть причины');
  const center = (c.start + c.end) / 2;
  assert.ok(center > 8 && center < 18, 'лучший кандидат — в громком регионе');
}

console.log('highlight OK');
