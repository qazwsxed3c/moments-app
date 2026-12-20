import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { api, jobPath, poll, upload } from './api.js';
import { clamp, time, Home, UploadScreen, Header, Timeline, Settings, Candidates, Export, Manual } from './view.jsx';

const preferenceKey = 'moments.settings.v1';
const defaults = { clipLength: 15, clipMin: 11, clipMax: 19, count: 3, focus: 'balanced' };
const exportDefaults = { format: 'camera', quality: 'fast', camera: { x: 1, y: 39, w: 22, h: 22 } };
const activeProjectKey = 'moments.active.v1';
const projectKey = (id) => 'moments.project.v1.' + id;
const getLocal = (key) => { try { return localStorage.getItem(key); } catch { return null; } };
const putLocal = (key, value) => {
  try { if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value); } catch {}
};
function readProject(id) {
  try { return JSON.parse(getLocal(projectKey(id))) || {}; } catch { return {}; }
}
function fromAnalysis(analysis) {
  return (analysis?.candidates || []).map((c, i) => ({ ...c, id: 'auto-' + i, selected: true, title: '' }));
}
const stageText = { audio: 'Анализируем звук…', scenes: 'Ищем смены сцен…', score: 'Подбираем фрагменты…' };
const halfHour = 30 * 60 * 1000;

function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem(preferenceKey)) || {};
    return {
      clipLength: Number(s.clipLength) >= 1 && Number(s.clipLength) <= 86400 ? s.clipLength : defaults.clipLength,
      clipMin: s.clipMin ?? Math.max(1, Math.round((Number(s.clipLength) || 15) * 0.75)), clipMax: s.clipMax ?? Math.min(86400, Math.round((Number(s.clipLength) || 15) * 1.25)),
      count: Number.isInteger(s.count) && s.count >= 1 && s.count <= 8 ? s.count : defaults.count,
      focus: ['balanced', 'audio', 'scenes'].includes(s.focus) ? s.focus : defaults.focus,
    };
  } catch { return defaults; }
}

function App() {
  const [job, setJob] = useState(null);
  const [projects, setProjects] = useState([]);
  const [restoring, setRestoring] = useState(() => !!getLocal(activeProjectKey));
  const [history, setHistory] = useState([]);
  const [incoming, setIncoming] = useState(null);
  const [demo, setDemo] = useState(false);
  const [settings, setSettings] = useState(loadSettings);
  const [analysis, setAnalysis] = useState(null);
  const [progress, setProgress] = useState(null);
  const [candidates, setCandidates] = useState([]);
  const [activeId, setActiveId] = useState(null);
  const [manual, setManual] = useState(null);
  const [output, setOutput] = useState(null);
  const [outputOptions, setOutputOptions] = useState(exportDefaults);
  const [current, setCurrent] = useState(0);
  const [mediaDuration, setMediaDuration] = useState(0);
  const [deleting, setDeleting] = useState(false);
  const [toasts, setToasts] = useState([]);

  const player = useRef(null), stopAt = useRef(null), manualCounter = useRef(0);
  const runs = useRef({}), toastTimers = useRef(new Set()), seq = useRef(0);
  const candidatesSection = useRef(null), exportPanel = useRef(null), timelineSection = useRef(null);
  const duration = analysis?.duration || job?.meta?.duration || mediaDuration;
  const selected = candidates.filter((c) => c.selected);
  const activeClip = candidates.find((c) => c.id === activeId) ?? candidates[0];

  useEffect(() => {
    try { localStorage.setItem(preferenceKey, JSON.stringify({ ...settings, clipLength: Number(settings.clipLength) })); } catch {}
  }, [settings]);

  useEffect(() => {
    const prevent = (e) => e.preventDefault();
    window.addEventListener('dragover', prevent);
    window.addEventListener('drop', prevent);
    return () => {
      window.removeEventListener('dragover', prevent);
      window.removeEventListener('drop', prevent);
      Object.values(runs.current).forEach((c) => c.abort());
      toastTimers.current.forEach(clearTimeout);
    };
  }, []);

  useEffect(() => {
    refreshProjects();
    const id = getLocal(activeProjectKey);
    if (id) openProject(id);
  }, []);

  useEffect(() => {
    if (!job) return;
    putLocal(activeProjectKey, job.jobId);
    putLocal(projectKey(job.jobId), JSON.stringify({ candidates, activeId, outputOptions, analysisId: analysis?.runId }));
  }, [job, candidates, activeId, outputOptions, analysis]);

  async function refreshProjects() {
    try { setProjects(await api('/api/jobs')); } catch { /* The next visit can retry. */ }
  }

  async function openProject(id) {
    const signal = begin('open');
    if (!signal) return;
    setRestoring(true);
    try {
      const data = await api(jobPath(id), { signal });
      if (!data.meta) throw new Error(data.error || 'Видео ещё не готово');
      const saved = readProject(id);
      setJob(data);
      putLocal(activeProjectKey, id);
      setAnalysis(data.analysis || null);
      const restored = Array.isArray(saved.candidates) ? saved.candidates : [];
      const outputMatches = (saved.analysisId || null) === (data.analysis?.runId || null);
      const list = Array.isArray(saved.candidates) && outputMatches ? restored :
        [...fromAnalysis(data.analysis), ...restored.filter((c) => c.manual)];
      setCandidates(list);
      setActiveId(saved.activeId || null);
      setOutputOptions({ ...exportDefaults, ...saved.outputOptions });
      manualCounter.current = Math.max(0, ...list.filter((c) => c.manual).map((c) => Number(c.id.slice(7)) || 0));
      setHistory((data.exports || []).filter((x) => x.status === 'done'));
      if (data.status === 'analyzing') {
        resumeAnalysis(id, list.filter((c) => c.manual));
      }
      const runningExport = (data.exports || []).find((x) => x.status === 'running');
      if (runningExport) {
        const exportSignal = begin('export');
        if (exportSignal) {
          setOutput({ running: true, percent: 0, text: 'Продолжаем экспорт…' });
          finishExport(id, runningExport.exportId, exportSignal).catch((e) => {
            if (!exportSignal.aborted) {
              setOutput({ percent: 0, text: e.message });
              toast('Не удалось продолжить экспорт: ' + e.message, true);
            }
          }).finally(() => finish('export', exportSignal));
        }
      }
    } catch (e) {
      if (!signal.aborted) {
        if (e.status === 404) putLocal(activeProjectKey, null);
        toast('Не удалось открыть проект: ' + e.message, true);
      }
    } finally { setRestoring(false); finish('open', signal); }
  }

  async function removeProject(id) {
    if (!window.confirm('Удалить проект, исходное видео и все экспорты?')) return;
    try {
      await api(jobPath(id), { method: 'DELETE' });
      putLocal(projectKey(id), null);
      refreshProjects();
      toast('Проект удалён');
    } catch (e) { toast('Не удалось удалить проект: ' + e.message, true); }
  }

  function toast(message, error = false) {
    const id = ++seq.current;
    setToasts((old) => [...old, { id, message, error }]);
    const timer = setTimeout(() => {
      setToasts((old) => old.filter((t) => t.id !== id));
      toastTimers.current.delete(timer);
    }, 4800);
    toastTimers.current.add(timer);
  }
  function begin(name) {
    if (runs.current[name]) return null;
    const controller = new AbortController();
    runs.current[name] = controller;
    return controller.signal;
  }
  function finish(name, signal) {
    if (runs.current[name]?.signal === signal) delete runs.current[name];
  }
  function reset() {
    Object.values(runs.current).forEach((c) => c.abort());
    runs.current = {};
    player.current?.pause();
    stopAt.current = null;
    manualCounter.current = 0;
    putLocal(activeProjectKey, null);
    setHistory([]); setOutputOptions(exportDefaults); refreshProjects();
    setJob(null); setIncoming(null); setDemo(false); setAnalysis(null); setProgress(null);
    setCandidates([]); setActiveId(null); setManual(null); setOutput(null); setCurrent(0); setMediaDuration(0); setDeleting(false);
  }
  function openJob(data) {
    if (!data?.jobId) throw new Error('Сервер не вернул номер проекта');
    setJob(data);
    putLocal(activeProjectKey, data.jobId);
  }
  async function importVideo(kind, value) {
    const signal = begin('import');
    if (!signal) return;
    if (kind === 'demo') setDemo(true);
    else setIncoming({ percent: 0, title: kind === 'file' ? `Загружаем «${value.name}»…` : 'Скачиваем видео по ссылке…' });
    const onProgress = (percent) => {
      if (!signal.aborted) setIncoming((old) => old && { ...old, percent });
    };
    try {
      let result;
      if (kind === 'file') result = await upload(value, onProgress);
      else if (kind === 'demo') result = await api('/api/demo', { method: 'POST', signal });
      else {
        const { jobId } = await api('/api/url', { method: 'POST', body: { url: value }, signal });
        result = await poll(jobPath(jobId), { interval: 1000, timeout: halfHour, signal,
          done: (data) => !!data.meta,
          onUpdate: (data) => onProgress(clamp(Math.round(Number(data.progress?.percent) || 0), 0, 99)),
        });
      }
      if (!signal.aborted) { openJob(result); if (kind !== 'file' && kind !== 'demo') runAuto(result); }
    } catch (e) {
      if (!signal.aborted) toast((kind === 'demo' ? 'Не удалось создать демо-видео: ' : 'Не удалось загрузить видео: ') + e.message, true);
    } finally {
      if (!signal.aborted) { setIncoming(null); setDemo(false); }
      finish('import', signal);
    }
  }

  async function analyze() {
    const clipMin = Number(settings.clipMin), clipMax = Number(settings.clipMax), clipLength = (clipMin + clipMax) / 2;
    if (!Number.isFinite(clipMin) || !Number.isFinite(clipMax) || clipMin < 1 || clipMax > 86400 || clipMin > clipMax || (duration && clipMin > duration)) { toast('Укажите корректный диапазон длины клипа', true); return; }
    const signal = begin('analysis');
    if (!signal) return;
    const path = jobPath(job.jobId);
    setProgress({ percent: 0, text: 'Анализируем видео…' });
    try {
      await api(path + '/analyze', { method: 'POST', signal, body: { ...settings, clipLength, clipMin, clipMax } });
      await finishAnalysis(job.jobId, signal, candidates.filter((c) => c.manual));
    } catch (e) {
      if (!signal.aborted) {
        if (e.status === 404) reset();
        toast('Не удалось завершить анализ: ' + e.message, true);
      }
    } finally {
      if (!signal.aborted) setProgress(null);
      finish('analysis', signal);
    }
  }

  async function finishAnalysis(id, signal, manualClips) {
    const data = await poll(jobPath(id), { interval: 1200, timeout: halfHour, signal,
      done: (j) => j.status === 'ready' && !!j.analysis,
      onUpdate: (j) => {
        if (!j.progress || signal.aborted) return;
        const p = j.progress;
        setProgress({ percent: clamp(Math.round(Number(p.percent) || 0), 0, 100),
          text: p.message || stageText[p.stage || p.step] || 'Анализируем видео…' });
      },
    });
    if (signal.aborted) return;
    const found = fromAnalysis(data.analysis);
    setAnalysis(data.analysis);
    setCandidates([...found, ...manualClips]);
    setActiveId(found[0]?.id ?? manualClips[0]?.id ?? null);
    toast(found.length ? `Найдено моментов: ${found.length}` : 'Ярких моментов не найдено — добавьте свой вручную');
    candidatesSection.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return found;
  }

  async function runAuto(jobData) {
    const clipMin = Number(settings.clipMin), clipMax = Math.min(180, Number(settings.clipMax)), clipLength = (clipMin + clipMax) / 2;
    if (!Number.isFinite(clipMin) || !Number.isFinite(clipMax) || clipMin < 1 || clipMax > 86400 || clipMin > clipMax) { toast('Укажите корректный диапазон длины клипа', true); return; }
    const signal = begin('analysis');
    if (!signal) return;
    setProgress({ percent: 0, text: 'Анализируем видео…' });
    try {
      await api(jobPath(jobData.jobId) + '/analyze', { method: 'POST', signal, body: { ...settings, count: 8, clipLength, clipMin, clipMax } });
      const found = await finishAnalysis(jobData.jobId, signal, []);
      if (found?.length && !signal.aborted) await exportClips(jobData.jobId, found);
    } catch (e) {
      if (!signal.aborted) toast('Не удалось автоматически создать клипы: ' + e.message, true);
    } finally {
      if (!signal.aborted) setProgress(null);
      finish('analysis', signal);
    }
  }

  function resumeAnalysis(id, manualClips) {
    const signal = begin('analysis');
    if (!signal) return;
    setProgress({ percent: 0, text: 'Продолжаем анализ…' });
    finishAnalysis(id, signal, manualClips).catch((e) => {
      if (!signal.aborted) toast('Не удалось продолжить анализ: ' + e.message, true);
    }).finally(() => {
      if (!signal.aborted) setProgress(null);
      finish('analysis', signal);
    });
  }

  function seek(t) {
    const el = player.current;
    if (!el) return;
    try { el.currentTime = clamp(t, 0, duration || Infinity); setCurrent(el.currentTime); } catch {}
  }
  function updateTime(e) {
    const el = e.currentTarget;
    if (stopAt.current !== null && el.currentTime >= stopAt.current) {
      const end = stopAt.current;
      stopAt.current = null;
      el.pause();
      el.currentTime = end;
    }
    setCurrent(el.currentTime);
  }
  function selectClip(c, scroll = false) {
    setActiveId(c.id);
    stopAt.current = null;
    player.current?.pause();
    seek(c.start);
    if (scroll) timelineSection.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  function trimClip(id, edge, value) {
    // The handles already clamp against the unchanged opposite edge.
    setCandidates((old) => old.map((c) => c.id === id ? { ...c, [edge]: value } : c));
    stopAt.current = null;
    player.current?.pause();
    seek(value);
  }
  function preview(c) {
    setActiveId(c.id);
    seek(c.start);
    stopAt.current = c.end;
    player.current?.play().catch(() => { stopAt.current = null; });
  }
  function openManual(which) {
    const t = player.current?.currentTime || 0;
    const end = which === 'end' ? t : Math.min(duration || t + 15, t + 15);
    const start = which === 'end' || end <= t ? Math.max(0, end - 15) : t;
    setManual({ start, end });
  }
  function addManual(start, end, title) {
    if (!Number.isFinite(start) || !Number.isFinite(end)) return 'Введите начало и конец фрагмента';
    start = clamp(start, 0, duration || Infinity);
    end = clamp(end, 0, duration || Infinity);
    if (end - start < .5 - 1e-8) return 'Конец должен быть как минимум на 0,5 секунды позже начала';
    const number = ++manualCounter.current;
    setCandidates((old) => [...old, { id: 'manual-' + number, start, end, title: title || 'Мой момент ' + number,
      scorePct: 100, selected: true, manual: true, reasons: ['вручную'] }]);
    setActiveId('manual-' + number);
    setManual(null); toast('Момент добавлен в список');
  }
  function edit(id, patch) {
    setCandidates((old) => old.map((c) => {
      if (c.id !== id) return c;
      if (patch.start === undefined && patch.end === undefined) return { ...c, ...patch };
      const limit = duration || Infinity;
      const span = Math.min(.5, limit);
      const start = patch.start === undefined ? c.start : clamp(patch.start, 0, limit - span);
      const end = clamp(patch.end ?? c.end, start + span, limit);
      return { ...c, ...patch, start, end };
    }));
  }

  async function exportClips(autoId, autoSelected) {
    const exportJobId = typeof autoId === 'string' ? autoId : job.jobId, exportSelection = Array.isArray(autoSelected) ? autoSelected : selected;

    if (!exportSelection.length) return;
    if (exportSelection.length > 20) { toast('Выберите не больше 20 клипов за один экспорт', true); return; }

    const signal = begin('export');
    if (!signal) return;
    const path = jobPath(exportJobId) + '/export';
    setOutput({ running: true, percent: 0, text: 'Отправляем на экспорт…' });
    try {
      const { exportId } = await api(path, { method: 'POST', signal, body: {
        clips: exportSelection.map((c, i) => ({ start: c.start, end: c.end, title: c.title.trim() || 'Момент ' + (i + 1) })),
        format: outputOptions.format, quality: outputOptions.quality, camera: outputOptions.camera,

      } });
      await finishExport(exportJobId, exportId, signal);
    } catch (e) {
      if (!signal.aborted) {
        if (e.status === 404) reset();
        else setOutput({ percent: 0, text: e.message });
        toast('Не удалось завершить экспорт: ' + e.message, true);
      }
    } finally { finish('export', signal); }
  }

  async function finishExport(id, exportId, signal) {
    const result = await poll(jobPath(id) + '/export/' + encodeURIComponent(exportId), {
      signal, interval: 1500, timeout: halfHour, done: (r) => r.status === 'done',
      onUpdate: ({ progress: p }) => {
        if (!p || signal.aborted) return;
        const total = Number(p.total) || 0, done = Number(p.done) || 0;
        setOutput({ running: true, percent: total ? clamp(Math.round(done / total * 100), 0, 100) : 0,
          text: [p.message, total ? `${done} из ${total}` : ''].filter(Boolean).join(' · ') });
      },
    });
    if (signal.aborted) return;
    setOutput({ percent: 100, text: 'Готово', result });
    setHistory((old) => [result, ...old.filter((x) => x.exportId !== result.exportId)]);
    toast('Экспорт завершён — файлы готовы к скачиванию');
    exportPanel.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  async function deleteJob(explicit) {
    if (!explicit) {
      if (progress || output?.running) { toast('Дождитесь окончания обработки', true); return; }
      reset();
      return;
    }
    if (!window.confirm('Удалить проект, исходное видео и все экспорты?')) return;
    const signal = begin('delete');
    if (!signal) return;
    setDeleting(true);
    try {
      await api(jobPath(job.jobId), { method: 'DELETE', signal });
      putLocal(projectKey(job.jobId), null);
      reset();
      if (explicit) toast('Проект удалён');
    } catch (e) {
      if (!signal.aborted) {
        if (e.status === 404) reset();
        else toast('Не удалось удалить проект: ' + e.message, true);
      }
    } finally {
      if (!signal.aborted) setDeleting(false);
      finish('delete', signal);
    }
  }

  return <>
    {job ? <main className="screen" id="screen-workspace">
      <Header job={job} onDelete={deleteJob} deleting={deleting} />
      <div className="ws-grid">
        <div className="ws-main">
          <section className="card player-card">
            <video ref={player} id="player" src={'/media/' + encodeURIComponent(job.jobId)} controls playsInline preload="metadata"
              onLoadedMetadata={(e) => setMediaDuration(Number.isFinite(e.currentTarget.duration) ? e.currentTarget.duration : 0)}
              onTimeUpdate={updateTime}
              onError={() => toast('Браузер не воспроизводит это видео. Попробуйте MP4 с H.264 или экспортируйте клип.', true)} />
            <div className="player-tools"><span className="player-time">{time(current)} / {time(mediaDuration || duration)}</span>
              <button className="btn btn-ghost btn-sm" disabled={!!progress} onClick={() => openManual('start')}>Задать начало</button>
              <button className="btn btn-ghost btn-sm" disabled={!!progress} onClick={() => openManual('end')}>Задать конец</button>
            </div>
          </section>
          <Timeline duration={duration} analysis={analysis} candidates={candidates} current={current} active={activeClip}
            sectionRef={timelineSection} onSelect={selectClip} onTrim={trimClip} onPreview={preview}
            onSeek={(t) => { stopAt.current = null; seek(t); }} />
        </div>
        <Settings value={settings} onChange={(patch) => setSettings((old) => ({ ...old, ...patch }))} progress={progress} onAnalyze={analyze} />
      </div>
      <Candidates list={candidates} busy={!!progress} analyzed={!!analysis} sectionRef={candidatesSection}
        jobId={job.jobId} duration={duration} onManual={openManual} onEdit={edit} onPlay={preview}
        activeId={activeClip?.id} onSelect={selectClip}
        onRemove={(id) => { setCandidates((old) => old.filter((c) => c.id !== id)); toast('Момент удалён из списка'); }} />
      <Export selected={selected} options={outputOptions} onChange={(patch) => setOutputOptions((old) => ({ ...old, ...patch }))}
        status={output} history={history} busy={!!progress} onStart={exportClips} onNew={reset} panelRef={exportPanel} />
    </main> : restoring ? <main className="screen"><p role="status">Открываем проект…</p></main> : incoming ? <UploadScreen progress={incoming.percent} title={incoming.title} /> :
      <Home pending={demo} projects={projects} onOpen={openProject} onRemove={removeProject} onFile={(f) => importVideo('file', f)} onUrl={(u) => importVideo('url', u)} onDemo={() => importVideo('demo')} />}
    {manual && <Manual initial={manual} onClose={() => setManual(null)} onAdd={addManual} />}
    <div className="toasts" aria-live="polite">{toasts.map((t) => <div key={t.id} className={'toast ' + (t.error ? 'toast-error' : 'toast-info')}>{t.message}</div>)}</div>
  </>;
}

createRoot(document.getElementById('root')).render(<App />);
