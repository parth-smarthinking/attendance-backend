let access = '';
let refreshing: Promise<boolean> | undefined;

export async function session(action: 'login' | 'mfa' | 'refresh' | 'logout', fields = {}) {
  const result = await fetch('/session', {
    method: 'POST', headers: { 'content-type': 'application/json', ...(access && { Authorization: 'Bearer ' + access }) },
    body: JSON.stringify({ action, ...fields }),
  });
  if (action === 'logout') access = '';
  if (result.status === 204) return null;
  const payload = await result.json();
  if (!result.ok) throw new Error(payload.error?.message || 'Unable to sign in');
  if (payload.data?.access_token) access = payload.data.access_token;
  return payload.data;
}

export function renew() {
  if (!refreshing) {
    const refresh = () => session('refresh').then(() => true, () => false);
    const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
    refreshing = (locks ? locks.request('attendance-refresh', refresh) : refresh()).finally(() => { refreshing = undefined; });
  }
  return refreshing;
}

export async function raw(path: string, method = 'GET', body?: unknown) {
  const send = () => fetch('/api/v1' + path, {
    method, headers: { Authorization: 'Bearer ' + access, ...(body && !(body instanceof FormData) ? { 'content-type': 'application/json' } : {}) },
    body: body instanceof FormData ? body : body === undefined ? undefined : JSON.stringify(body),
  });
  let response = await send();
  if (response.status === 401 && await renew()) response = await send();
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    const fields = payload?.error?.details?.fields;
    const detail = Array.isArray(fields) ? fields.map((x) => typeof x === 'string' ? x : x.message).filter(Boolean).join(', ') : '';
    throw new Error([payload?.error?.message || 'Request failed (' + response.status + ')', detail].filter(Boolean).join('. '));
  }
  return response;
}

export async function api(path: string, method = 'GET', body?: unknown) {
  const response = await raw(path, method, body);
  return response.status === 204 ? null : response.json();
}

export async function download(response: Response, name: string) {
  const url = URL.createObjectURL(await response.blob());
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function query(fields: Record<string, string | number | undefined>) {
  const values = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) if (value !== undefined && value !== '') values.set(key, String(value));
  return values.size ? '?' + values : '';
}
