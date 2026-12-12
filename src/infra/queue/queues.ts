/** BullMQ queue names and job names (BRD 7.9), shared by API producers and worker consumers. */
export const Queues = {
  attendance: 'attendance',
  reports: 'reports',
  maintenance: 'maintenance',
  integrations: 'integrations', // [P3]
  /** consumed by the API process: the sync needs the user-management services */
  hrms: 'hrms', // [P3]
} as const;

export const Jobs = {
  autoCheckout: 'auto-checkout',
  dailyClose: 'daily-close',
  alertDelivery: 'alert-delivery',
  pushReceipts: 'push-receipts',
  shiftReminder: 'shift-reminder',
  missedCheckoutReminder: 'missed-checkout-reminder',
  signalWatch: 'signal-watch', // LOCATION_SIGNAL_LOST: pings stopped during a shift
  teamAbsenceSummary: 'team-absence-summary', // NTF-01 push: daily absent list to managers
  reportExport: 'report-export',
  pingRetention: 'ping-retention',
  dataRetention: 'data-retention',
  selfieCleanup: 'selfie-cleanup',
  tokenCleanup: 'refresh-token-cleanup',
  webhookDelivery: 'webhook-delivery', // [P3] INT-02
  hrmsSync: 'hrms-sync', // [P3] INT-03 nightly inbox
} as const;
