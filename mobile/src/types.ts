export interface Session { access_token: string; refresh_token: string }
export interface AppConfig { min_app_version: string; privacy_policy_version: string; privacy_policy_url: string | null }
export interface Person {
  id: string; full_name: string; employee_code: string; role: string; phone?: string; designation?: string;
  department?: { name: string }; manager?: { full_name: string }; sites?: { id: string; name: string }[];
  shift?: { name: string; start: string; end: string }; profile_photo_key?: string;
  device?: { status: string; model?: string }; device_status?: string; privacy_consent?: { version: string; accepted_at: string | null };
}
export interface Point { lat: number; lng: number }
export interface Fix { latitude: number; longitude: number; accuracy: number; altitude: number | null; timestamp: number; mocked: boolean; provider: string }
export interface Site {
  id: string; name: string; geofence_type: 'CIRCLE' | 'POLYGON'; center?: Point; radius_m?: number; polygon?: Point[];
  max_accuracy_m: number | null; timezone?: string; allowed_from?: string; allowed_to?: string;
}
export interface Today {
  date: string; server_time: string; shift?: { name: string; start: string; end: string; grace_min: number; is_night_shift: boolean };
  is_week_off: boolean; holiday?: { name: string }; state: string; status: string; check_in_at: string | null; check_out_at: string | null;
  worked_minutes: number; late_minutes: number; sites: Site[]; limits: { max_accuracy_m: number; max_location_age_s: number; strict_accuracy_buffer: boolean };
  app: AppConfig; device_status: string;
}
export interface PunchResult {
  server_time: string; punch_type: 'CHECK_IN' | 'CHECK_OUT'; site: { id: string; name: string }; status: string; late_minutes: number; worked_minutes: number | null;
}
export interface Month {
  month: string; days: { date: string; status: string }[];
  summary: Record<string, number>;
}
export interface Day {
  date: string; status: string; check_in_at: string | null; check_out_at: string | null; check_in_site?: { name: string }; check_out_site?: { name: string };
  worked_minutes: number; late_minutes: number; is_auto_checkout: boolean; remarks?: string;
  punches: { id: string; punch_type: string; selfie_key?: string }[];
}
