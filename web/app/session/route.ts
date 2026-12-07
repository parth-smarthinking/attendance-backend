import { NextRequest, NextResponse } from 'next/server';

const COOKIE = 'attendance_session';
const paths = { login: 'login', mfa: 'login/otp', refresh: 'refresh', logout: 'logout' } as const;
const failure = (message: string, status: number) => NextResponse.json({ error: { message } }, { status });

export async function POST(request: NextRequest) {
  const host = request.headers.get('x-forwarded-host') ?? request.headers.get('host');
  const origin = request.headers.get('origin');
  if (origin && (!URL.canParse(origin) || new URL(origin).host !== host)) return failure('Invalid request origin', 403);
  let input: { action: keyof typeof paths; email?: string; password?: string; mfa_token?: string; otp?: string };
  try { input = await request.json(); } catch { return failure('Invalid request', 400); }
  if (!input || !Object.hasOwn(paths, input.action)) return failure('Invalid session action', 400);

  const refreshToken = request.cookies.get(COOKIE)?.value;
  const secure = request.headers.get('x-forwarded-proto') === 'https' || request.nextUrl.protocol === 'https:';
  const cookieOptions = { path: '/session', httpOnly: true, sameSite: 'strict' as const, secure };
  if ((input.action === 'refresh' || input.action === 'logout') && !refreshToken) {
    return input.action === 'refresh' ? failure('Sign in again', 401) : new NextResponse(null, { status: 204 });
  }
  const body = input.action === 'login' ? { email: input.email, password: input.password }
    : input.action === 'mfa' ? { otp: input.otp, mfa_token: input.mfa_token } : { refresh_token: refreshToken };

  const headers = new Headers({ 'content-type': 'application/json' });
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) headers.set('x-forwarded-for', forwarded);
  const requestId = request.headers.get('x-request-id');
  if (requestId) headers.set('x-request-id', requestId);
  const auth = request.headers.get('authorization');
  if (input.action === 'logout' && auth) headers.set('authorization', auth);

  try {
    const base = (process.env.API_INTERNAL_URL || 'http://127.0.0.1:3000') + '/api/v1/auth/';
    const upstream = await fetch(base + paths[input.action], { method: 'POST', headers, body: JSON.stringify(body), cache: 'no-store', signal: AbortSignal.timeout(15_000) });
    if (input.action === 'logout') {
      const result = new NextResponse(null, { status: 204 });
      result.cookies.set(COOKIE, '', { ...cookieOptions, maxAge: 0 });
      return result;
    }
    const payload = await upstream.json();
    const refresh = payload.data?.refresh_token;
    if (refresh) delete payload.data.refresh_token;
    const result = NextResponse.json(payload, { status: upstream.status, headers: { 'cache-control': 'no-store' } });
    if (refresh) result.cookies.set(COOKIE, refresh, { ...cookieOptions, maxAge: 30 * 86400 });
    if (input.action === 'refresh' && upstream.status === 401) result.cookies.set(COOKIE, '', { ...cookieOptions, maxAge: 0 });
    return result;
  } catch {
    return failure('Attendance API is temporarily unavailable', 502);
  }
}
