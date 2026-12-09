# analytics module  [P3]

**Status:** built.

`GET /analytics/overview?from=&to=&department_id=&site_id=` (Admin: everyone, Manager: own team). Default range:
the last 12 calendar months up to today; at most 400 days.

Returns `summary`, `monthly` (one row per month, empty months included), `departments` and `blocked_by_reason`.

- attendance % = (present + late + missed check-out + half day x 0.5) / working days, where working days leave out
  week off, holiday and approved leave
- late % = days flagged late / days attended
- blocked attempts are counted by month in the business timezone

- **BRD requirements:** ANL-01
- **Tables:** reads attendance_days, blocked_attempts, users, departments
