export const MIN_CLIP_SECONDS = 0.5;

export function edgeBounds(clip, duration, edge) {
  const minimum = Math.min(duration, MIN_CLIP_SECONDS);
  if (edge === 'start') {
    let max = Math.max(0, clip.end - minimum);
    // Keep an exact half-second interval valid for the export API despite float rounding.
    if (clip.end - max < minimum) max = Math.max(0, max - Number.EPSILON * Math.max(1, max));
    return { min: 0, max };
  }
  let min = Math.min(duration, clip.start + minimum);
  if (min - clip.start < minimum) min = Math.min(duration, min + Number.EPSILON * Math.max(1, min));
  return { min, max: duration };
}

export function constrainEdge(clip, duration, edge, seconds) {
  const { min, max } = edgeBounds(clip, duration, edge);
  return Math.min(max, Math.max(min, Math.round(seconds * 10) / 10));
}

export function keyboardEdge(key, value, bounds, shiftKey = false) {
  const step = shiftKey ? 1 : 0.1;
  const delta = { ArrowLeft: -step, ArrowDown: -step, ArrowRight: step, ArrowUp: step, PageDown: -1, PageUp: 1 }[key];
  if (key === 'Home') return bounds.min;
  if (key === 'End') return bounds.max;
  return delta === undefined ? null : value + delta;
}
