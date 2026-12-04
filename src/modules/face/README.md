# face module  [P3]

**Status:** planned. Generated in the API phase after the foundation review.

Face enrolment and verification via a self-hosted Python (InsightFace) microservice; liveness.

- **BRD requirements:** FACE-01..05
- **Endpoints:** BRD 10.3: POST /users/:id/face/enrol|reset
- **Tables:** face_profiles, punches.face_*

Layout when built: `face.module.ts`, `face.controller.ts`, `face.service.ts`, `dto/`, `*.spec.ts`.
