import type { Request } from 'express';

export interface RequestMeta {
  ip: string | null;
  userAgent: string | null;
  requestId: string | null;
  deviceUid: string | null;
  appVersion: string | null;
}

/** Client metadata used by auth, audit and punch records. */
export function requestMeta(req: Request): RequestMeta {
  const header = (name: string) => {
    const v = req.headers[name];
    return typeof v === 'string' && v.length > 0 ? v : null;
  };
  const deviceUid = header('x-device-id');
  return {
    ip: req.ip ?? null,
    userAgent: header('user-agent')?.slice(0, 255) ?? null,
    requestId: header('x-request-id'),
    deviceUid: deviceUid && deviceUid.length <= 128 ? deviceUid : null,
    appVersion: header('x-app-version')?.slice(0, 20) ?? null,
  };
}
