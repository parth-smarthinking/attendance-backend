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

`FaceVerifierService.verify()` runs before the punch transaction (5 s timeout). Every check-in, check-out and break
is compared with the person's **registered face** (`face_reference=PROFILE`):

| Person | Registered face |
|---|---|
| enrolled by an admin (3 photos) | that enrolment |
| not enrolled, has stored check-in selfies | their earliest check-in selfie (after an admin reset: the earliest since the reset), saved as the face profile the first time it is needed |
| not enrolled, first check-in ever | none yet: this selfie is only checked for one live face, and once the check-in is accepted it becomes the face profile |

A face registered from a selfie has `enrolled_by = null` and an audit entry `FACE_ENROL` with reason "Registered from
the first check-in selfie". If the wrong person's selfie was registered, an admin resets the face (or enrols 3 photos).

The face is compared **before** the liveness check, so a different person is told "Face not matching" rather than
being told their photo looks like a screen.

Outcomes:

| Outcome | Punch |
|---|---|
| no face / more than one face / score < `face_match_threshold` ("Face not matching …") | blocked `FACE_MISMATCH` (422, logged as a blocked attempt) |
| liveness < `face_liveness_min`, or face too close to the edge for the liveness check | blocked `LIVENESS_FAILED` |
| score < `face_suspicious_below` | accepted, `face_result=LOW_CONFIDENCE`, `review_status=SUSPICIOUS` |
| otherwise | accepted, `MATCH` |
| service not configured or down, or no usable reference | accepted, `NOT_CHECKED` |

`GET /punches` returns `face_result`, `face_reference`, `face_score`, `liveness_score`, filters on `face_result` and sorts on `face_score`.
