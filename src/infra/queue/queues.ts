/** BullMQ queue names and job names (BRD 7.9), shared by API producers and worker consumers. */
export const Queues = {
  attendance: 'attendance',
  reports: 'reports',
  maintenance: 'maintenance',
} as const;

export const Jobs = {
  autoCheckout: 'auto-checkout',
  dailyClose: 'daily-close',
  alertDelivery: 'alert-delivery',
  pushReceipts: 'push-receipts',
  shiftReminder: 'shift-reminder',
  missedCheckoutReminder: 'missed-checkout-reminder',
  reportExport: 'report-export',
  pingRetention: 'ping-retention',
  dataRetention: 'data-retention',
  selfieCleanup: 'selfie-cleanup',
  tokenCleanup: 'refresh-token-cleanup',
} as const;
