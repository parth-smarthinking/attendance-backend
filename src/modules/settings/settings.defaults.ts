/**
 * System settings and their defaults (BRD 5.2, 9.1, 10.1, NFR-13).
 * Seeded into the `settings` table; the service falls back to these when a
 * key is missing. Phase 2/3 keys are present now so the settings screen (W16)
 * never needs a schema change.
 */
export const SETTING_DEFAULTS = {
  // ---- Phase 1 (BRD 5.2)
  max_accuracy_m: { value: 50, description: 'Worst GPS accuracy accepted in metres (site can override)' },
  max_location_age_s: { value: 30, description: 'Oldest accepted GPS fix in seconds' },
  default_radius_m: { value: 100, description: 'Default circle radius for new sites' },
  early_checkin_min: { value: 60, description: 'Minutes before shift start that check-in opens' },
  auto_checkout_after_min: { value: 120, description: 'Minutes after shift end to auto check-out' },
  phone_time_diff_flag_min: { value: 5, description: 'Flag punch when phone clock differs by more' },
  selfie_retention_days: { value: 90, description: 'Days before selfies are deleted' },
  auto_approve_first_device: { value: true, description: 'Approve the first device of a new user automatically' },
  strict_accuracy_buffer: { value: false, description: 'Require the accuracy circle fully inside the fence' },
  otp_expiry_s: { value: 300, description: 'OTP validity in seconds' },
  otp_max_attempts: { value: 3, description: 'Wrong OTP tries before a 15-minute lock' },
  timezone: { value: 'Asia/Kolkata', description: 'Business timezone for dates and reports' },
  min_app_version: { value: '1.0.0', description: 'Force update below this app version (NFR-13)' },
  privacy_policy_url: { value: '', description: 'Public HTTPS link to the employee privacy policy' },
  privacy_policy_version: { value: '1', description: 'Current privacy policy version users must accept (NFR-07)' },

  // ---- Phase 2 (BRD 9.1)
  regularization_window_days: { value: 7, description: 'How many days back a regularization can be raised' },
  regularization_per_month: { value: 3, description: 'Max regularizations per employee per month' },
  overtime_min_threshold: { value: 30, description: 'Minutes beyond full day before overtime counts' },
  ping_interval_min: { value: 3, description: 'Minutes between location readings while checked in (also recorded without network or with location off)' },
  outside_tolerance_min: { value: 10, description: 'Minutes outside site before LEFT_SITE alert' },
  offline_punch_max_age_h: { value: 12, description: 'Offline punches older than this at sync are rejected' },
  repeated_blocks_threshold: { value: 5, description: 'Blocked attempts in 1 hour that raise REPEATED_BLOCKS' },

  // ---- Phase 3 (BRD 10.1)
  face_match_threshold: { value: 0.6, description: 'Face similarity below this blocks the punch' },
  face_suspicious_below: { value: 0.7, description: 'Face similarity below this (but above threshold) flags SUSPICIOUS' },
  face_liveness_min: { value: 0.5, description: 'Liveness score below this rejects a face photo as a photo of a photo or screen' },
} as const;

export type SettingKey = keyof typeof SETTING_DEFAULTS;
export type SettingValue<K extends SettingKey> = (typeof SETTING_DEFAULTS)[K]['value'] extends number
  ? number
  : (typeof SETTING_DEFAULTS)[K]['value'] extends boolean
    ? boolean
    : string;
