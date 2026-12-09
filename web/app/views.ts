export const statuses = ['PRESENT', 'LATE', 'HALF_DAY', 'ABSENT', 'MISSED_CHECKOUT', 'WEEK_OFF', 'HOLIDAY'];
export const roles = ['EMPLOYEE', 'MANAGER', 'ADMIN', 'SUPER_ADMIN'];
const active = ['ACTIVE', 'INACTIVE'];
const attempts = ['CHECK_IN', 'CHECK_OUT'];
const reviews = ['NONE', 'SUSPICIOUS', 'VERIFIED'];
const reasons = ['LOCATION_OFF', 'PERMISSION_DENIED', 'MOCK_LOCATION', 'STALE_LOCATION', 'LOW_ACCURACY', 'OUTSIDE_GEOFENCE', 'OUTSIDE_SHIFT_WINDOW', 'DEVICE_NOT_APPROVED', 'DEVICE_COMPROMISED', 'ALREADY_CHECKED_IN', 'NOT_CHECKED_IN', 'SELFIE_REQUIRED', 'SELFIE_INVALID'];
export type Column = [string, string, string?];
export type Filter = [string, string, string[] | 'date' | 'month' | 'year' | 'users' | 'sites' | 'departments'];
export interface View { title: string; path: string; columns: Column[]; filters?: Filter[]; admin?: boolean }
const dates: Filter[] = [['from', 'From', 'date'], ['to', 'To', 'date']];
const employee: Filter = ['user_id', 'Employee', 'users'];
const department: Filter = ['department_id', 'Department', 'departments'];
const site: Filter = ['site_id', 'Site', 'sites'];
export const views: Record<string, View> = {
  today: { title: 'Today', path: '/dashboard/today', filters: [site, department, ['state', 'State', ['CHECKED_IN', 'CHECKED_OUT', 'NOT_YET_IN', 'ABSENT', 'OFF', 'LATE']]], columns: [
    ['user.full_name', 'Employee', 'employee'], ['user.employee_code', 'Code'], ['department.name', 'Department'], ['shift.name', 'Shift'],
    ['check_in_at', 'In', 'check_in_at'], ['check_in_site.name', 'Site'], ['check_out_at', 'Out', 'check_out_at'], ['worked_minutes', 'Worked (min)'], ['status', 'Status', 'status'], ['late_minutes', 'Late (min)'], ['selfie_key', 'Selfie'],
  ] },
  attendance: { title: 'Attendance', path: '/attendance', filters: [...dates, employee, department, site, ['status', 'Status', statuses], ['is_late', 'Late only', ['true']], ['is_auto_checkout', 'Auto check-out only', ['true']], ['is_manually_edited', 'Edited only', ['true']]], columns: [
    ['date', 'Date', 'date'], ['user.employee_code', 'Code', 'employee_code'], ['user.full_name', 'Employee', 'employee_name'], ['department.name', 'Department'],
    ['shift.name', 'Shift'], ['check_in_at', 'In', 'check_in_at'], ['check_in_site.name', 'In site'], ['check_out_at', 'Out', 'check_out_at'], ['check_out_site.name', 'Out site'],
    ['worked_minutes', 'Worked (min)', 'worked_minutes'], ['late_minutes', 'Late (min)', 'late_minutes'], ['early_exit_minutes', 'Early exit'], ['status', 'Status', 'status'], ['flags', 'Flags'],
  ] },
  punches: { title: 'Punches', path: '/punches', filters: [...dates, employee, site, ['type', 'Type', attempts], ['review_status', 'Review', reviews], ['time_mismatch', 'Clock mismatch only', ['true']]], columns: [
    ['server_time', 'Time', 'time'], ['user.full_name', 'Employee', 'employee'], ['punch_type', 'Type'], ['source', 'Source'], ['site.name', 'Site'],
    ['distance_from_site_m', 'Distance (m)', 'distance'], ['accuracy_m', 'Accuracy (m)', 'accuracy'], ['latitude', 'Latitude'], ['longitude', 'Longitude'],
    ['device.model', 'Device'], ['time_mismatch', 'Clock mismatch'], ['selfie_key', 'Selfie'], ['review_status', 'Review'],
  ] },
  blocked: { title: 'Blocked attempts', path: '/blocked-attempts', filters: [...dates, employee, ['reason', 'Reason', reasons], ['source', 'Source', ['SERVER', 'CLIENT']]], columns: [
    ['server_time', 'Time', 'time'], ['user.full_name', 'Employee', 'employee'], ['attempt_type', 'Attempt'], ['reason', 'Reason', 'reason'], ['nearest_site.name', 'Nearest site'],
    ['distance_from_site_m', 'Distance (m)'], ['accuracy_m', 'Accuracy (m)'], ['latitude', 'Latitude'], ['longitude', 'Longitude'], ['device.model', 'Device'],
    ['is_mocked', 'Mocked'], ['is_rooted', 'Rooted'], ['source', 'Source'],
  ] },
  users: { title: 'People', path: '/users', filters: [['status', 'Status', active], ['role', 'Role', roles], department, site, ['manager_id', 'Manager', 'users']], columns: [
    ['profile_photo_key', 'Photo'], ['employee_code', 'Code', 'employee_code'], ['full_name', 'Name', 'full_name'], ['phone', 'Phone'], ['email', 'Email'], ['role', 'Role'],
    ['department.name', 'Department', 'department'], ['manager.full_name', 'Manager'], ['sites', 'Sites'], ['shift.name', 'Shift'], ['device.status', 'Device'], ['status', 'Status'], ['last_login_at', 'Last login', 'last_login_at'],
  ] },
  devices: { title: 'Devices', path: '/devices', admin: true, filters: [['status', 'Status', ['PENDING', 'APPROVED', 'REJECTED', 'REVOKED']], ['platform', 'Platform', ['ANDROID', 'IOS', 'WEB']], employee], columns: [
    ['requested_at', 'Requested', 'created_at'], ['user.full_name', 'Employee', 'employee'], ['platform', 'Platform'], ['model', 'Model'], ['os_version', 'OS'], ['app_version', 'App'],
    ['is_rooted', 'Rooted'], ['is_emulator', 'Emulator'], ['current_approved_device.model', 'Current device'], ['status', 'Status'], ['last_seen_at', 'Last seen', 'last_seen_at'],
  ] },
  sites: { title: 'Sites', path: '/sites', admin: true, filters: [['status', 'Status', active]], columns: [
    ['code', 'Code', 'code'], ['name', 'Name', 'name'], ['address', 'Address'], ['geofence_type', 'Geofence'], ['radius_m', 'Radius (m)'],
    ['max_accuracy_m', 'Accuracy (m)'], ['allowed_from', 'Open from'], ['allowed_to', 'Open until'], ['assigned_users', 'Assigned'], ['status', 'Status'],
  ] },
  shifts: { title: 'Shifts', path: '/shifts', admin: true, filters: [['is_active', 'Active', ['true', 'false']]], columns: [
    ['name', 'Name', 'name'], ['start_time', 'Start'], ['end_time', 'End'], ['is_night_shift', 'Night shift'], ['grace_min', 'Grace (min)'], ['half_day_min', 'Half day (min)'],
    ['full_day_min', 'Full day (min)'], ['week_off_days', 'Week off'], ['users', 'Assigned'], ['is_active', 'Active'],
  ] },
  holidays: { title: 'Holidays', path: '/holidays', admin: true, filters: [['year', 'Year', 'year'], site], columns: [
    ['holiday_date', 'Date', 'date'], ['day', 'Day'], ['name', 'Name'], ['site_name', 'Site'], ['is_optional', 'Optional'],
  ] },
  departments: { title: 'Departments', path: '/departments', admin: true, columns: [['code', 'Code', 'code'], ['name', 'Name', 'name'], ['is_active', 'Active']] },
  audit: { title: 'Audit log', path: '/audit-logs', admin: true, filters: [...dates, ['actor_id', 'Actor', 'users']], columns: [
    ['created_at', 'Time', 'time'], ['actor.full_name', 'Actor'], ['actor_role', 'Role'], ['action', 'Action'], ['entity_type', 'Entity'], ['reason', 'Reason'], ['ip_address', 'IP address'],
  ] },
};

export const reports: Record<string, { title: string; filters: Filter[] }> = {
  daily: { title: 'Daily attendance', filters: [['date', 'Date', 'date'], site, department] },
  muster: { title: 'Monthly muster', filters: [['month', 'Month', 'month'], site, department] },
  late: { title: 'Late arrivals', filters: [...dates, department] },
  blocked: { title: 'Blocked attempts', filters: [...dates, department, ['reason', 'Reason', reasons]] },
  'punch-audit': { title: 'Punch audit', filters: [...dates, employee, department] },
  payroll: { title: 'Payroll summary', filters: [['month', 'Month', 'month'], department] },
};
export const defaults: Record<string, string> = { daily: 'day', muster: 'month', late: 'range', blocked: 'range', 'punch-audit': 'range', payroll: 'month' };
export type Row = Record<string, unknown>;
export type Options = Record<'users' | 'sites' | 'shifts' | 'departments', { value: string; label: string }[]>;
export function at(row: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((item, key) => item && typeof item === 'object' ? (item as Row)[key] : undefined, row);
}
export function dateNow() { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()); }
export function label(value: string) { return value.toLowerCase().replaceAll('_', ' ').replace(/^./, char => char.toUpperCase()); }
export function display(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value)) {
    return new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' }).format(new Date(value));
  }
  if (Array.isArray(value)) return value.map(entry => typeof entry === 'object' && entry ? (entry.name ?? entry.code ?? '') : display(entry)).filter(Boolean).join(', ') || '—';
  if (typeof value === 'object') return Object.entries(value).filter(([, on]) => on).map(([key]) => label(key)).join(', ') || '—';
  return /^[A-Z_]+$/.test(String(value)) && String(value).includes('_') ? label(String(value)) : String(value);
}
