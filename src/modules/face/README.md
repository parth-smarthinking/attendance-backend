# face module  [P3]

**Status:** built: enrolment (FACE-01, FACE-05) and the selfie check at each punch (FACE-02..04). The face service is in `face-service/`.

| Method | Path | Notes |
|---|---|---|
| GET | /users/:id/face | Enrolment status (not in BRD 10.3) |
| POST | /users/:id/face/enrol | multipart, exactly 3 `photos` (JPEG/PNG, 5 MB each) |
| POST | /users/:id/face/reset | `{ reason? }`; wipes the embedding |

Admin and Super Admin. Enrolment is done under admin supervision, so the admin's call is the approval: the profile
is ACTIVE at once and the photos are never stored. Each photo must contain exactly one face, pass the liveness check
(`face_liveness_min`, default 0.5) and look like the other two (similarity >= `face_match_threshold`). The stored
reference is the normalised mean embedding (512 x float32), encrypted with `DATA_ENCRYPTION_KEY`.

## Face service contract

Set `FACE_SERVICE_URL` (and optionally `FACE_SERVICE_TOKEN`). Without it, enrolment answers 503 SERVICE_UNAVAILABLE.

```
POST {FACE_SERVICE_URL}/v1/embed           multipart, one or more "images"
Authorization: Bearer {FACE_SERVICE_TOKEN}
200 { "model_version": "buffalo_l+live",
      "faces": [ { "embedding": [512 floats], "liveness": 0.97, "liveness_status": "ok", "face_count": 1 }, ... ] }   one entry per image
```

- **BRD requirements:** FACE-01..05
- **Tables:** face_profiles (punches.face_score / liveness_score / face_result for FACE-02)

## Punch-time check (FACE-02..04)

`FaceVerifierService.verify()` runs before the punch transaction (5 s timeout). What the selfie is compared with:

| Person | Check-in | Check-out / break |
|---|---|---|
| ACTIVE face profile | enrolled face (`face_reference=PROFILE`) | enrolled face (`PROFILE`) |
| no profile | only checked for exactly one live face, saved `NOT_CHECKED` | that day's check-in selfie (`face_reference=CHECK_IN`) |

So an employee who was never enrolled still cannot have someone else check out for them. If the check-in selfie is
missing, deleted or has no usable face, the check-out is only checked for one live face and saved `NOT_CHECKED`.

Outcomes:

| Outcome | Punch |
|---|---|
| no face / more than one face / score < `face_match_threshold` | blocked `FACE_MISMATCH` (422, logged as a blocked attempt) |
| liveness < `face_liveness_min`, or face too close to the edge for the liveness check | blocked `LIVENESS_FAILED` |
| score < `face_suspicious_below` | accepted, `face_result=LOW_CONFIDENCE`, `review_status=SUSPICIOUS` |
| otherwise | accepted, `MATCH` |
| service not configured or down, or no usable reference | accepted, `NOT_CHECKED` |

`GET /punches` returns `face_result`, `face_reference`, `face_score`, `liveness_score`, filters on `face_result` and sorts on `face_score`.
