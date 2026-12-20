export const jobPath = (id) => '/api/jobs/' + encodeURIComponent(id);
export const delay = (ms, signal) => new Promise((resolve, reject) => {
  if (signal.aborted) { reject(signal.reason); return; }
  const abort = () => { clearTimeout(timer); reject(signal.reason); };
  const timer = setTimeout(() => {
    signal.removeEventListener('abort', abort);
    resolve();
  }, ms);
  signal.addEventListener('abort', abort, { once: true });
});

export async function api(path, { method = 'GET', body, signal } = {}) {
  const res = await fetch(path, {
    method, signal,
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error(data?.error || 'HTTP ' + res.status), { status: res.status });
  return data;
}

export function upload(file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/upload');
    xhr.setRequestHeader('x-filename', encodeURIComponent(file.name));
    xhr.responseType = 'json';
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(Math.round(e.loaded / e.total * 100));
    };
    xhr.onload = () => {
      const data = xhr.response;
      if (xhr.status >= 200 && xhr.status < 300 && data?.jobId) resolve(data);
      else reject(new Error(data?.error || 'HTTP ' + xhr.status));
    };
    xhr.onerror = () => reject(new Error('Не удалось отправить файл на сервер'));
    xhr.send(file);
  });
}

// Never overlap requests. A bounded deadline also applies to stalled fetches.
export async function poll(path, { interval, timeout, signal, onUpdate, done }) {
  const timeoutSignal = AbortSignal.timeout(timeout);
  const requestSignal = AbortSignal.any([signal, timeoutSignal]);
  while (true) {
    await delay(interval, requestSignal);
    let result;
    try {
      result = await api(path, { signal: requestSignal });
    } catch (e) {
      if (requestSignal.aborted || (e.status && e.status < 500)) throw e;
      continue;
    }
    onUpdate?.(result);
    if (result.status === 'error') throw new Error(result.error || 'Операция завершилась с ошибкой');
    if (done(result)) return result;
  }
}
