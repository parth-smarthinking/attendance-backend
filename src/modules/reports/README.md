# reports module  [P1]

**Status:** planned. Generated in the API phase after the foundation review.

Six reports with JSON preview and XLSX/PDF export; exports above 5,000 rows run as a background job.

- **BRD requirements:** RPT-01..07
- **Endpoints:** BRD 7.7: GET /reports/*, POST /reports/export, GET /reports/exports/:id
- **Tables:** report_exports

Layout when built: `reports.module.ts`, `reports.controller.ts`, `reports.service.ts`, `dto/`, `*.spec.ts`.
