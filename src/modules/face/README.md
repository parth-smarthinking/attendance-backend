# face module  [P3]

**Status:** enrolment built (FACE-01, FACE-05). Checking the selfie at each punch (FACE-02..04) is not built yet.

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
200 { "model_version": "arcface-r100",
      "faces": [ { "embedding": [512 floats], "liveness": 0.97, "face_count": 1 }, ... ] }   one entry per image
```

- **BRD requirements:** FACE-01, FACE-05 (FACE-02..04 pending)
- **Tables:** face_profiles (punches.face_score / liveness_score / face_result for FACE-02)
