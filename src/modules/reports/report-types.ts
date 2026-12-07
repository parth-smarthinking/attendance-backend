import type { AlertStatus, AlertType, RequestStatus } from '../../generated/prisma/client';

export const REPORT_TYPES = ['daily', 'muster', 'late', 'blocked', 'punch_audit', 'payroll', 'leave_register', 'leave_balance', 'regularization', 'overtime', 'alerts'] as const;
export type ReportType = (typeof REPORT_TYPES)[number];

/** Canonical filter object; the GET query strings and POST /reports/export `filters` both map onto it. */
export interface ReportFilters {
  year?: number;
  leave_type_id?: string;
  status?: RequestStatus;
  alert_status?: AlertStatus;
  alert_type?: AlertType;
  date?: string;
  month?: string;
  from?: string;
  to?: string;
  site_id?: string;
  department_id?: string;
  user_id?: string;
  reason?: string[];
  search?: string;
  sort?: string;
}

export interface ReportColumn {
  key: string;
  header: string;
  /** relative width hint for PDF / XLSX */
  width?: number;
}

export type ReportCell = string | number | null;
export type ReportRow = Record<string, ReportCell>;

export interface ReportResult {
  title: string;
  columns: ReportColumn[];
  rows: ReportRow[];
}

/** BRD 4.10 RPT-07: bigger exports run as a background job. */
export const INLINE_EXPORT_MAX_ROWS = 5000;

export function orderReport(report: ReportResult, filters: Pick<ReportFilters, 'search' | 'sort'>): ReportResult {
  const query = filters.search?.trim().toLocaleLowerCase();
  const rows = query ? report.rows.filter(row => report.columns.some(({ key }) => String(row[key] ?? '').toLocaleLowerCase().includes(query))) : report.rows;
  const fields = new Set(report.columns.map(({ key }) => key));
  const order = filters.sort?.split(',').map(value => value.trim()).map(value => ({
    key: value.replace(/^-/, ''), direction: value.startsWith('-') ? -1 : 1,
  })).filter(({ key }) => fields.has(key));
  if (order?.length) {
    rows.sort((a, b) => {
      for (const { key, direction } of order) {
        const left = a[key], right = b[key];
        const result = typeof left === 'number' && typeof right === 'number'
          ? left - right : String(left ?? '').localeCompare(String(right ?? ''), undefined, { numeric: true });
        if (result) return result * direction;
      }
      return 0;
    });
  }
  return { ...report, rows };
}
