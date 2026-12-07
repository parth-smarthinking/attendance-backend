import * as Location from 'expo-location';
import * as Device from 'expo-device';
import JailMonkey from 'jail-monkey';
import { requireOptionalNativeModule } from 'expo';
import { Platform } from 'react-native';
import type { Fix, Point, Site, Today } from './types';

export type LocationBlock = 'LOCATION_OFF' | 'PERMISSION_DENIED' | 'MOCK_LOCATION' | 'DEVICE_COMPROMISED';
export class LocationError extends Error {
  constructor(readonly code: LocationBlock, message: string) { super(message); }
}

export function integrity() {
  return { is_rooted: JailMonkey.isJailBroken(), is_emulator: !Device.isDevice };
}
export async function permission() {
  if (!await Location.hasServicesEnabledAsync()) return 'LOCATION_OFF';
  return (await Location.getForegroundPermissionsAsync()).granted ? 'READY' : 'PERMISSION_DENIED';
}
export async function freshFix(): Promise<Fix> {
  const device = integrity();
  if (device.is_rooted || device.is_emulator) throw new LocationError('DEVICE_COMPROMISED', 'This device cannot mark attendance.');
  const state = await permission();
  if (state !== 'READY') throw new LocationError(state, state === 'LOCATION_OFF' ? 'Location is off.' : 'Allow location access to continue.');
  if (Platform.OS === 'android' && JailMonkey.canMockLocation()) throw new LocationError('MOCK_LOCATION', 'Turn off mock location apps before punching.');
  let fix: Fix;
  if (Platform.OS === 'ios') {
    const native = requireOptionalNativeModule<{ getCurrentFix(): Promise<Omit<Fix, 'provider'>> }>('AttendanceLocation');
    if (!native) throw new Error('This build is missing the iOS location integrity module.');
    fix = { ...await native.getCurrentFix(), provider: 'core-location' };
  } else {
    const position = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Highest });
    const { latitude, longitude, altitude, accuracy } = position.coords;
    if (accuracy === null) throw new Error('GPS accuracy is unavailable. Try again outdoors.');
    fix = { latitude, longitude, altitude, accuracy, timestamp: position.timestamp, mocked: position.mocked === true, provider: 'android-location' };
  }
  if (fix.mocked) throw new LocationError('MOCK_LOCATION', 'Simulated GPS was detected.');
  if (Math.abs(Date.now() - fix.timestamp) > 10_000) throw new Error('Wait for a fresh GPS fix and try again.');
  return fix;
}

const rad = (degrees: number) => degrees * Math.PI / 180;
const meters = 6_371_008.8;
function distance(a: Point, b: Point) {
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2
    + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * meters * Math.asin(Math.min(1, Math.sqrt(h)));
}
function polygonDistance(p: Point, vertices: Point[]) {
  const local = (v: Point) => ({ x: rad(v.lng - p.lng) * Math.cos(rad(p.lat)) * meters, y: rad(v.lat - p.lat) * meters });
  const points = vertices.map(local);
  let inside = false;
  let edge = Infinity;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const a = points[j], b = points[i];
    const dx = b.x - a.x, dy = b.y - a.y;
    const length = dx * dx + dy * dy;
    const t = length ? Math.max(0, Math.min(1, -(a.x * dx + a.y * dy) / length)) : 0;
    edge = Math.min(edge, Math.hypot(a.x + dx * t, a.y + dy * t));
    if ((a.y > 0) !== (b.y > 0) && a.x + dx * -a.y / dy > 0) inside = !inside;
  }
  return inside || edge < 0.05 ? -edge : edge;
}
function signedDistance(position: Point, site: Site) {
  if (site.geofence_type === 'CIRCLE' && site.center && site.radius_m) return distance(position, site.center) - site.radius_m;
  return site.polygon && site.polygon.length >= 3 ? polygonDistance(position, site.polygon) : Infinity;
}
export function siteStatus(fix: Fix, today: Today) {
  const point = { lat: fix.latitude, lng: fix.longitude };
  const candidates = today.sites.map(site => ({ site, distance: signedDistance(point, site) })).sort((a, b) => a.distance - b.distance);
  const matching = candidates.find(candidate => candidate.distance <= (today.limits.strict_accuracy_buffer ? -fix.accuracy : 0)
    && fix.accuracy <= (candidate.site.max_accuracy_m ?? today.limits.max_accuracy_m));
  if (matching) return { inside: true, message: 'Inside ' + matching.site.name };
  const nearest = candidates[0];
  if (!nearest || !Number.isFinite(nearest.distance)) return { inside: false, message: 'No active work site assigned.' };
  if (nearest.distance <= 0) return { inside: false, message: 'GPS accuracy is too low. Move further inside ' + nearest.site.name + '.' };
  return { inside: false, message: 'Outside ' + nearest.site.name + ' · ' + Math.round(nearest.distance) + ' m' };
}
