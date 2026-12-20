import React, { useId, useMemo, useState } from 'react';
import { jobPath } from './api.js';
import { preciseTime, TrimHandle } from './trim-controls.jsx';

export const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
export const fmt = (n, digits = 0) => Number(n).toLocaleString('ru-RU', { maximumFractionDigits: digits });
export const mb = (n) => fmt(n / 1048576, 1) + ' МБ';
export function time(n) {
  const s = Math.floor(Number.isFinite(n) ? Math.max(0, n) : 0);
  const two = (x) => String(x).padStart(2, '0');
  return (s >= 3600 ? Math.floor(s / 3600) + ':' + two(Math.floor(s / 60) % 60) : Math.floor(s / 60)) + ':' + two(s % 60);
}

export function Progress({ value, label }) {
  return <div className="progress" role="progressbar" aria-label={label} aria-valuenow={value} aria-valuemin={0} aria-valuemax={100}>
    <div className="progress-bar" style={{ width: value + '%' }} />
  </div>;
}

export function Home({ onFile, onUrl, onDemo, pending, projects, onOpen, onRemove }) {
  const file = React.useRef(null);
  const [url, setUrl] = useState('');
  const [drag, setDrag] = useState(false);
  return <main className="screen" id="screen-home"><div className="home-inner">
    <img src="/favicon.svg" alt="" className="brand-logo" />
    <div><h1 className="brand-title">Лучшие <span className="accent">моменты</span></h1>
      <p className="brand-sub">Находит яркие фрагменты по звуку, речи и смене сцен — и режет клипы для Shorts/Reels</p></div>
    <div id="drop-zone" className={'drop-zone' + (drag ? ' dragover' : '')} role="button" tabIndex={0}
      aria-label="Загрузить видеофайл" aria-disabled={pending}
      onClick={() => !pending && file.current.click()} onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (!pending) file.current.click(); }
      }} onDragOver={(e) => { e.preventDefault(); setDrag(!pending); }}
      onDragLeave={() => setDrag(false)} onDrop={(e) => {
        e.preventDefault(); setDrag(false); if (!pending && e.dataTransfer.files[0]) onFile(e.dataTransfer.files[0]);
      }}>
      <svg className="dz-icon" viewBox="0 0 48 48" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M24 32V8" /><path d="M14 17l10-10 10 10" /><path d="M6 30v8a4 4 0 0 0 4 4h28a4 4 0 0 0 4-4v-8" />
      </svg><p className="dz-title">Перетащите видео сюда</p>
      <p className="dz-sub">или нажмите, чтобы выбрать файл · MP4, WebM, MOV…</p>
    </div>
    <input ref={file} type="file" id="file-input" accept="video/*" hidden onChange={(e) => {
      if (e.target.files[0]) onFile(e.target.files[0]); e.target.value = '';
    }} />
    <form className="url-row" onSubmit={(e) => { e.preventDefault(); if (url.trim() && !pending) onUrl(url.trim()); }}>
      <input id="url-input" type="url" aria-label="Ссылка на видео" placeholder="https://… ссылка на видео из интернета" autoComplete="off" spellCheck={false} value={url} onChange={(e) => setUrl(e.target.value)} />
      <button id="btn-url" type="submit" className="btn btn-ghost" disabled={!url.trim() || pending}>По ссылке</button>
    </form>
    <p className="dz-sub url-note">Поддерживаются видео YouTube, записи и клипы Twitch, а также прямые публичные ссылки на видеофайлы.</p>
    <button id="btn-demo" type="button" className="btn btn-primary btn-lg" disabled={pending} onClick={onDemo}>{pending ? 'Создаём демо…' : 'Демо-видео'}</button>
    {!!projects.length && <section className="card recent-projects" aria-label="Сохранённые проекты"><h2>Сохранённые проекты</h2>
      <ul>{projects.map((p) => <li key={p.jobId}>
        <button type="button" className="btn btn-ghost" onClick={() => onOpen(p.jobId)} disabled={pending || !p.meta}>{p.filename}</button>
        <button type="button" className="btn btn-danger btn-sm" aria-label={`Удалить проект: ${p.filename}`} onClick={() => onRemove(p.jobId)} disabled={pending}>Удалить</button>
      </li>)}</ul>
    </section>}
    <p className="disclaimer">Алгоритм оценивает звук и динамику, а не смысл — просмотрите и поправьте границы.</p>
  </div></main>;
}

export function UploadScreen({ progress, title }) {
  return <main className="screen" id="screen-upload"><div className="upload-inner">
    <h2>{title}</h2><Progress value={progress} label="Загрузка видео" /><p>{progress}%</p>
  </div></main>;
}

export function Header({ job, onDelete, deleting }) {
  const m = job.meta;
  return <header className="ws-header">
    <img src="/favicon.svg" alt="Лучшие моменты" className="ws-logo" />
    <div className="ws-file"><h2 className="ws-filename">{job.filename || 'Видео'}</h2>
      <div className="chips">{m && <>
        {m.duration > 0 && <span className="chip">{time(m.duration)}</span>}
        {!!(m.width && m.height) && <span className="chip">{m.width}×{m.height}</span>}
        <span className={'chip ' + (m.hasAudio ? 'chip-ok' : 'chip-warn')}>{m.hasAudio ? 'Есть звук' : 'Без звука'}</span>
        {!!m.sizeBytes && <span className="chip">{mb(m.sizeBytes)}</span>}
      </>}</div>
    </div><div className="ws-actions">
      <button className="btn btn-ghost" disabled={deleting} onClick={() => onDelete(false)}>Другое видео</button>
      <button className="btn btn-danger" disabled={deleting} onClick={() => onDelete(true)}>Удалить</button>
    </div>
  </header>;
}

const left = 30, right = 986, top = 22, bottom = 198;
export function Timeline({ duration, analysis, candidates, current, active, onSeek, onSelect, onTrim, onPreview, sectionRef }) {
  const svg = React.useRef(null);
  const help = useId();
  const [draft, setDraft] = useState(null);
  const activeIndex = active ? candidates.findIndex((c) => c.id === active.id) : -1;
  const activeDraft = active && draft?.id === active.id ? draft : null;
  const display = activeDraft ? { ...active, [activeDraft.edge]: activeDraft.value } : active;
  const gradient = useId();
  const dur = duration || 1;
  const x = (n) => left + clamp(n / dur, 0, 1) * (right - left);
  const y = (n) => bottom - clamp(n || 0, 0, 1) * (bottom - top);
  const graph = useMemo(() => {
    const bins = analysis?.bins || [], cuts = analysis?.cuts || [];
    const step = Math.max(1, Math.ceil(bins.length / 3000));
    const cutStep = Math.max(1, Math.ceil(cuts.length / 1500));
    const points = bins.filter((_, i) => i % step === 0);
    return { points: points.map((b) => x(b.t).toFixed(1) + ',' + y(b.score).toFixed(1)).join(' '),
      first: x(points[0]?.t), last: x(points.at(-1)?.t), cuts: cuts.filter((_, i) => i % cutStep === 0) };
  }, [analysis, dur]);
  const gridStep = Math.max(15, Math.ceil(dur / 600 / 15) * 15);
  const xPosition = (n) => x(n) / 10;
  return <section className="card timeline-card" ref={sectionRef} aria-label="Таймлайн и обрезка">
    <div className="timeline-plot">
    <svg ref={svg} id="timeline" viewBox="0 0 1000 240" preserveAspectRatio="none" role="img" aria-label="График ярких моментов" onClick={(e) => {
      const rect = e.currentTarget.getBoundingClientRect();
      if (duration && rect.width) onSeek(((e.clientX - rect.left) / rect.width * 1000 - left) / (right - left) * dur);
    }}>
      <defs><linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stopColor="#ffb454" stopOpacity=".5" /><stop offset="1" stopColor="#ffb454" stopOpacity=".03" />
      </linearGradient></defs>
      {Array.from({ length: Math.floor(dur / gridStep) + 1 }, (_, i) =>
        <line key={i} x1={x(i * gridStep)} x2={x(i * gridStep)} y1={top} y2={bottom} className="tl-grid" />)}
      {[.25, .5, .75, 1].map((n) => <line key={n} x1={left} x2={right} y1={y(n)} y2={y(n)} className="tl-hgrid" />)}
      {graph.points && <><path d={`M${graph.first},${bottom} ${graph.points} L${graph.last},${bottom} Z`} className="tl-score" style={{ fill: `url(#${gradient})` }} />
        <polyline points={graph.points} className="tl-score-line" /></>}
      {graph.cuts.map((c, i) => <line key={i} x1={x(c.t)} x2={x(c.t)} y1={top} y2={top + 18} className="tl-cut" />)}
      {candidates.map((c) => <rect key={c.id} x={x(c.start)} y={top + 34} width={Math.max(2.5, x(c.end) - x(c.start))}
        height={bottom - top - 42} rx="5" className={'tl-cand' + (c.manual ? ' tl-cand-manual' : '')}
        onClick={(e) => { e.stopPropagation(); onSelect(c); }} />)}
      {display && <rect className="tl-trim-range" x={x(display.start)} y={top + 34} width={Math.max(1, x(display.end) - x(display.start))}
        height={bottom - top - 42} rx="4" />}
      {!!duration && <g className="tl-cursor" transform={`translate(${x(activeDraft?.value ?? current)},0)`}>
        <line y1={top - 8} y2={bottom + 8} className="tl-playhead" />
        <polygon points={`-7,${top - 8} 7,${top - 8} 0,${top - 20}`} className="tl-playhead-cap" />
      </g>}
    </svg>
    {duration > 0 && display && ['start', 'end'].map((edge) => <TrimHandle key={active.id + edge} edge={edge}
      clip={active} display={display} duration={duration} position={xPosition(display[edge])}
      getPlotWidth={() => (svg.current?.getBoundingClientRect().width || 0) * (right - left) / 1000}
      description={help} onDraft={(change) => setDraft(change ? { ...change, id: active.id } : null)}
      onCommit={(side, value) => onTrim(active.id, side, value)} />)}
    </div>
    <div className="timeline-labels">{[0, .25, .5, .75, 1].map((n) => <span key={n}>{time(dur * n)}</span>)}</div>
    {display && duration > 0 && <div className="trim-toolbar">
      <div><p className="trim-readout"><strong>Клип №{activeIndex + 1}</strong>
        <span data-testid="trim-range">{preciseTime(display.start)} – {preciseTime(display.end)}</span>
        <span className="trim-length">{preciseTime(display.end - display.start)}</span>
      </p><p className="trim-hint" id={help}>Потяни ручки или используй стрелки. Shift + стрелка: шаг 1 сек.</p></div>
      <button type="button" className="btn btn-ghost btn-sm" onClick={() => onPreview(active)} disabled={!!activeDraft}>Смотреть обрезку</button>
    </div>}
  </section>;
}

function Boundary({ label, value, max, onEdit, className }) {
  const [draft, setDraft] = useState(null);
  return <label className="field field-sm"><span>{label}</span>
    <input type="number" step=".1" min="0" max={max || undefined} inputMode="decimal" className={className}
      value={draft ?? value} onChange={(e) => setDraft(e.target.value)} onBlur={() => {
        if (draft !== null && draft.trim() && Number.isFinite(Number(draft))) onEdit(Number(draft));
        setDraft(null);
      }} onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }} />
  </label>;
}
function Thumbnail({ src, alt }) {
  const [failed, setFailed] = useState(false);
  return failed ? <div className="thumb-ph" aria-hidden="true">🎬</div> :
    <img className="cand-thumb" loading="lazy" decoding="async" src={src} alt={alt} onError={() => setFailed(true)} />;
}
function Candidate({ c, i, jobId, duration, activeId, onEdit, onPlay, onRemove, onSelect }) {
  const src = jobPath(jobId) + '/thumb?t=' + ((c.start + c.end) / 2).toFixed(1) + '&w=320';
  return <article className={'cand-card' + (c.selected ? ' cand-selected' : '') + (activeId === c.id ? ' cand-active' : '')}>
    <Thumbnail key={src} src={src} alt={`Кадр момента №${i + 1}`} />
    <div className="cand-body">
      <div className="cand-head"><span className="cand-num">№{i + 1}</span>
        <span className="cand-time">{preciseTime(c.start)} – {preciseTime(c.end)}</span>
        <span className="cand-badges"><span className="badge badge-score">{fmt(Math.round(c.scorePct ?? (c.score || 0) * 100))}%</span>
          {c.manual && <span className="badge badge-manual">вручную</span>}</span>
      </div>
      <div className="cand-dur">Длительность: {preciseTime(c.end - c.start)}</div>
      {!!c.reasons?.length && <div className="reasons">{c.reasons.slice(0, 4).map((r, n) => <span className="reason-chip" key={n}>{r}</span>)}</div>}
      <div className="cand-fields">
        <Boundary label="Начало, сек" value={c.start} max={duration} className="cand-start" onEdit={(start) => onEdit(c.id, { start })} />
        <Boundary label="Конец, сек" value={c.end} max={duration} className="cand-end" onEdit={(end) => onEdit(c.id, { end })} />
        <label className="field field-sm field-wide"><span>Название</span><input type="text" maxLength={80} className="cand-title"
          placeholder="Название (необязательно)" value={c.title} onChange={(e) => onEdit(c.id, { title: e.target.value })} /></label>
      </div>
      <div className="cand-actions">
        <label className="take-label"><input type="checkbox" className="cand-check" checked={c.selected} onChange={(e) => onEdit(c.id, { selected: e.target.checked })} /><span>взять</span></label>
        <button type="button" className="btn btn-ghost btn-sm cand-trim" aria-pressed={activeId === c.id} onClick={() => onSelect(c, true)}>На шкале</button>
        <button type="button" className="btn btn-ghost btn-icon btn-play" title="Воспроизвести фрагмент" aria-label="Воспроизвести фрагмент" onClick={() => onPlay(c)}>▶</button>
        <button type="button" className="btn btn-ghost btn-icon btn-del" title="Удалить из списка" aria-label="Удалить из списка" onClick={() => onRemove(c.id)}>✕</button>
      </div>
    </div>
  </article>;
}

export function Candidates({ list, busy, analyzed, onManual, sectionRef, ...props }) {
  return <section className="card candidates-card" ref={sectionRef}><div className="section-head">
    <h3>Кандидаты</h3><button className="btn btn-ghost" onClick={() => onManual()} disabled={busy}>＋ Добавить свой момент</button>
  </div>{busy ? <div className="skeleton-grid" aria-hidden="true">{[0, 1, 2].map((i) => <div key={i} className="skeleton-card">
    <div className="sk-thumb" /><div className="sk-line" /><div className="sk-line short" /></div>)}</div> :
    list.length ? <div className="candidates-grid">{list.map((c, i) => <Candidate key={c.id} {...{ ...props, c, i }} />)}</div> :
      <p className="empty">{analyzed ? 'Ярких моментов не нашлось — добавьте свой вручную.' : 'Нажмите «Найти лучшие моменты» или добавьте свой момент вручную.'}</p>}
  </section>;
}

export function Settings({ value, onChange, onAnalyze, progress }) {
  return <aside className="ws-side"><section className="card settings-card"><h3>Настройки поиска</h3>
    <label className="field">Длина клипа, сек: от<input type="number" min="1" max="86400" step="1" inputMode="numeric" value={value.clipMin} onChange={(e) => onChange({ clipMin: e.target.value })} /></label>
    <label className="field">Длина клипа, сек: до<input type="number" min="1" max="86400" step="1" inputMode="numeric" value={value.clipMax} onChange={(e) => onChange({ clipMax: e.target.value })} /></label>
    <label className="field">Количество (до 8)<select value={value.count} onChange={(e) => onChange({ count: Number(e.target.value) })}>
      {Array.from({ length: 8 }, (_, i) => <option key={i + 1}>{i + 1}</option>)}</select></label>
    <label className="field">Акцент<select value={value.focus} onChange={(e) => onChange({ focus: e.target.value })}>
      <option value="balanced">Баланс</option><option value="audio">Речь и звук</option><option value="scenes">Динамика и сцены</option>
    </select></label>
    <button id="btn-analyze" className="btn btn-primary btn-block" disabled={!!progress} onClick={onAnalyze}>Найти лучшие моменты</button>
    {progress && <div className="analysis-status">
      <div className="status-row"><span>{progress.text}</span><span>{progress.percent}%</span></div>
      <Progress value={progress.percent} label="Анализ видео" />
    </div>}
  </section></aside>;
}

function localDownload(value) {
  return typeof value === 'string' && value.startsWith('/api/download/') ? value : undefined;
}
export function Export({ selected, options, onChange, status, history, busy, onStart, onNew, panelRef }) {
  return <section className="card export-card"><div className="section-head"><h3>Экспорт</h3>
    <span className="export-summary">Выбрано {selected.length} · суммарно {time(selected.reduce((n, c) => n + c.end - c.start, 0))}</span></div>
    <div className="export-settings">
      <label className="field">Формат<select id="sel-format" value={options.format} onChange={(e) => onChange({ format: e.target.value })}>
        <option value="original">Оригинал</option><option value="vertical">Вертикаль 9:16</option><option value="square">Квадрат 1:1</option><option value="camera">Камера сверху 9:16</option>
      </select></label>
      <label className="field">Качество<select value={options.quality} onChange={(e) => onChange({ quality: e.target.value })}>
        <option value="fast">Быстрее</option><option value="balanced">Сбалансированно</option><option value="best">Лучше</option>
      </select></label>
    </div>
      {options.format === 'camera' && <div>
        <p className="hint">Область камеры в исходном кадре, %</p>
        <div className="export-settings">
          {[['x', 'Слева', 1], ['y', 'Сверху', 39], ['w', 'Ширина', 22], ['h', 'Высота', 22]].map(([k, label, def]) =>
            <label className="field" key={k}>{label}<input type="number" min={k === 'w' || k === 'h' ? 1 : 0} max="100" step="1" value={options.camera?.[k] ?? def} onChange={(e) => onChange({ camera: { ...(options.camera || {}), [k]: Number(e.target.value) } })} /></label>)}
        </div>
      </div>}
    <p className="hint">Клипы сохраняются с точными границами. Каждый экспорт хранится отдельно.</p>
    <button id="btn-export" className="btn btn-primary btn-lg" disabled={!selected.length || busy || status?.running} onClick={onStart}>Вырезать и скачать</button>
    {status && <div className="export-panel" ref={panelRef}>
      <Progress value={status.percent} label="Экспорт клипов" /><p className="export-progress-text">{status.text}</p>
      {status.result && <><div className="export-files">
        <div className="export-files-head">Готово файлов: {status.result.files?.length || 0}</div>
        {status.result.files?.map((f, i) => <a className="file-row" key={i} href={localDownload(f.url)} download={f.name}>
          <span className="file-name">{f.name || 'клип'}</span><span className="file-meta">
            {[Number.isFinite(f.duration) ? time(f.duration) : '', f.size ? mb(f.size) : ''].filter(Boolean).join(' · ')}</span>
        </a>)}
      {status.result.files?.map((f, i) => <details key={i} style={{margin:'8px 0'}}><summary>Предпросмотр: {f.name || 'Клип'}</summary><video controls preload="none" src={localDownload(f.url)} style={{display:'block', width:'100%', maxWidth:360, maxHeight:480, background:'#000', marginTop:8}} /></details>)}
      </div><div className="export-actions">
        {status.result.zip && <a className="btn btn-primary" href={localDownload(status.result.zip.url)} download={status.result.zip.name}>
          Скачать ZIP{status.result.zip.size ? ' (' + mb(status.result.zip.size) + ')' : ''}</a>}
        <button className="btn btn-ghost" onClick={onNew}>Новый проект</button>
      </div></>}
    </div>}
    {!!history.length && <details className="exports-history"><summary>История экспорта ({history.length})</summary>
      <ul>{history.map((item) => <li key={item.exportId}>
        <strong>{new Date(item.createdAt).toLocaleString('ru-RU')} · {item.format === 'vertical' ? '9:16' : item.format === 'square' ? '1:1' : 'Оригинал'}</strong>
        <div className="history-links">
          {item.zip && <a className="btn btn-ghost btn-sm" href={localDownload(item.zip.url)} download={item.zip.name}>ZIP</a>}
          {item.files.map((file, i) => <a className="btn btn-ghost btn-sm" key={file.name} href={localDownload(file.url)} download={file.name}>MP4 №{i + 1}</a>)}
        </div>
      </li>)}</ul>
    </details>}
  </section>;
}

export function Manual({ initial, onClose, onAdd }) {
  const dialog = React.useRef(null);
  const [error, setError] = useState(null);
  React.useEffect(() => {
    const node = dialog.current;
    node.showModal();
    return () => { if (node.open) node.close(); };
  }, []);
  return <dialog ref={dialog} className="manual-dialog" aria-labelledby="modal-manual-title"
    onCancel={(e) => { e.preventDefault(); onClose(); }} onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
    <form className="modal-card" noValidate onSubmit={(e) => {
      e.preventDefault(); const f = new FormData(e.currentTarget);
      const message = onAdd(parseFloat(f.get('start')), parseFloat(f.get('end')), String(f.get('title')).trim());
      if (message) setError(message);
    }}>
      <h3 id="modal-manual-title">Добавить свой момент</h3>
      <div className="field-grid">
        <label className="field">Начало, сек<input name="start" type="number" min="0" step=".1" inputMode="decimal" defaultValue={initial.start.toFixed(1)} autoFocus /></label>
        <label className="field">Конец, сек<input name="end" type="number" min="0" step=".1" inputMode="decimal" defaultValue={initial.end.toFixed(1)} /></label>
      </div>
      <label className="field">Название<input name="title" type="text" maxLength={80} placeholder="Например: победный гол" /></label>
      {error && <p className="manual-error" role="alert">{error}</p>}
      <div className="modal-actions"><button type="button" className="btn btn-ghost" onClick={onClose}>Отмена</button>
        <button type="submit" className="btn btn-primary">Добавить</button></div>
    </form>
  </dialog>;
}
