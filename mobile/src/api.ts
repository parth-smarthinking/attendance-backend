import * as SecureStore from 'expo-secure-store';
import * as Application from 'expo-application';
import * as Device from 'expo-device';
import { Platform } from 'react-native';
import type { Session } from './types';

const key = 'attendance.refresh.v1';
const base = process.env.EXPO_PUBLIC_API_URL?.replace(/\/$/, '') ?? '';
export const version = Application.nativeApplicationVersion ?? '1.0.0';
let token = '';
let refreshToken = '';
let deviceId = '';
let redirectToLogin: () => void = () => {};
let pendingRefresh: Promise<void> | undefined;

export class ApiError extends Error {
  constructor(message: string, readonly code: string, readonly status: number, readonly details?: Record<string, unknown>) { super(message); }
}
export async function getDevice() {
  deviceId = Platform.OS === 'android' ? Application.getAndroidId() : await Application.getIosIdForVendorAsync() || '';
  if (!deviceId) throw new Error('The device identifier is unavailable. Reopen the app and try again.');
  return { device_uid: deviceId, platform: Platform.OS === 'android' ? 'ANDROID' : 'IOS', model: Device.modelName ?? undefined,
    os_version: Device.osVersion ?? undefined, app_version: version };
}

export function onSessionLost(handler: () => void) { redirectToLogin = handler; }

async function request<T>(path: string, method: string, body?: unknown, authorized = true): Promise<T> {
  if (!base || (!__DEV__ && !base.startsWith('https://'))) throw new Error('Configure an HTTPS attendance API for this build.');
  const multipart = body instanceof FormData;
  const controller = new AbortController();
  const stop = setTimeout(() => controller.abort(), multipart ? 30_000 : 15_000);
  const response = await fetch(base + path, {
    method, headers: {
      Accept: 'application/json', 'X-App-Version': version, ...(deviceId && { 'X-Device-Id': deviceId }),
      ...(authorized && token ? { Authorization: 'Bearer ' + token } : {}),
      ...(body && !multipart ? { 'Content-Type': 'application/json' } : {}),
    },
    body: multipart ? body : body === undefined ? undefined : JSON.stringify(body),
    signal: controller.signal,
  }).finally(() => clearTimeout(stop));
  if (response.status === 204) return undefined as T;
  const envelope = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(envelope.error?.message ?? 'Request failed (' + response.status + ')', envelope.error?.code ?? 'REQUEST_FAILED', response.status, envelope.error?.details);
  return envelope.data as T;
}

export async function saveSession(session: Session) {
  await SecureStore.setItemAsync(key, session.refresh_token, { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY });
  token = session.access_token;
  refreshToken = session.refresh_token;
}
export async function clearSession() {
  token = ''; refreshToken = '';
  await SecureStore.deleteItemAsync(key);
}
export async function restoreSession() {
  refreshToken = await SecureStore.getItemAsync(key) ?? '';
  if (!refreshToken) return false;
  await rotate();
  return true;
}
async function rotate() {
  if (!pendingRefresh) pendingRefresh = (async () => {
    if (!refreshToken) throw new ApiError('Sign in again.', 'UNAUTHORIZED', 401);
    try { await saveSession(await request<Session>('/auth/refresh', 'POST', { refresh_token: refreshToken }, false)); }
    catch (err) {
      if (err instanceof ApiError && [401, 403].includes(err.status)) { await clearSession(); redirectToLogin(); }
      throw err;
    }
  })().finally(() => { pendingRefresh = undefined; });
  return pendingRefresh;
}
export async function api<T>(path: string, method = 'GET', body?: unknown, authorized = true): Promise<T> {
  try { return await request<T>(path, method, body, authorized); }
  catch (err) {
    if (!authorized || !(err instanceof ApiError) || err.status !== 401 || path === '/auth/logout') throw err;
    await rotate();
    return request<T>(path, method, body, authorized);
  }
}
export async function logout() {
  try { if (refreshToken) await api('/auth/logout', 'POST', { refresh_token: refreshToken }); }
  finally { await clearSession(); }
}
