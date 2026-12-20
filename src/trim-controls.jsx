import React, { useRef } from 'react';
import { constrainEdge, edgeBounds, keyboardEdge } from './trim.js';

export function preciseTime(seconds) {
  const tenths = Math.round(Math.max(0, seconds) * 10);
  const total = Math.floor(tenths / 10);
  const pad = (n) => String(n).padStart(2, '0');
  return (total >= 3600 ? Math.floor(total / 3600) + ':' + pad(Math.floor(total / 60) % 60) : Math.floor(total / 60))
    + ':' + pad(total % 60) + ',' + (tenths % 10);
}

export function TrimHandle({ edge, clip, display, duration, position, getPlotWidth, onDraft, onCommit, description }) {
  const drag = useRef(null);
  const value = display[edge];
  const bounds = edgeBounds(clip, duration, edge);
  const label = edge === 'start' ? 'Начало клипа' : 'Конец клипа';
  const rounded = (n) => Number(n.toFixed(5));
  const relative = (e, d) => constrainEdge(clip, duration, edge, d.start + (e.clientX - d.x) / d.width * duration);

  function cancel(e) {
    if (drag.current?.pointer !== e.pointerId) return;
    drag.current = null;
    onDraft(null);
  }

  return <div className={'trim-marker trim-marker-' + edge} style={{ left: position + '%' }}>
    <button className="trim-handle" type="button" role="slider" aria-label={label}
      aria-describedby={description} aria-orientation="horizontal"
      aria-valuemin={rounded(bounds.min)} aria-valuemax={rounded(bounds.max)} aria-valuenow={rounded(value)}
      aria-valuetext={preciseTime(value)} title={label}
      onPointerDown={(e) => {
        if (e.button !== 0 || !e.isPrimary || drag.current) return;
        const width = getPlotWidth();
        if (!width) return;
        e.currentTarget.focus({ preventScroll: true });
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { pointer: e.pointerId, x: e.clientX, start: clip[edge], width };
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (d?.pointer !== e.pointerId || Math.abs(d.x - e.clientX) < 1 && !d.moved) return;
        d.moved = true;
        onDraft({ edge, value: relative(e, d) });
      }}
      onPointerUp={(e) => {
        const d = drag.current;
        if (d?.pointer !== e.pointerId) return;
        drag.current = null;
        onDraft(null);
        if (d.moved) onCommit(edge, relative(e, d));
      }}
      onPointerCancel={cancel} onLostPointerCapture={cancel}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && drag.current) {
          e.preventDefault();
          cancel({ pointerId: drag.current.pointer });
          return;
        }
        if (drag.current) return;
        const next = keyboardEdge(e.key, clip[edge], bounds, e.shiftKey);
        if (next === null) return;
        e.preventDefault();
        onCommit(edge, e.key === 'Home' || e.key === 'End' ? next : constrainEdge(clip, duration, edge, next));
      }}>
      <span aria-hidden="true">{edge === 'start' ? '◀' : '▶'}</span>
    </button>
  </div>;
}
