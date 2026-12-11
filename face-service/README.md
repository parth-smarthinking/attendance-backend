# Face service

Small Python service the API calls to compare punch selfies (FACE-02..04) and to enrol faces (FACE-01).
It uses [InsightFace](https://github.com/deepinsight/insightface): SCRFD face detection, ArcFace embeddings
(`buffalo_l`) and the InsightFace liveness add-on (live person vs photo of a photo or a screen).

The service only measures; the API decides (thresholds are settings: `face_match_threshold` 0.6,
`face_suspicious_below` 0.7, `face_liveness_min` 0.5). See `src/modules/face/README.md` for the rules.

```
POST /v1/embed   multipart, 1-4 "images" (JPEG/PNG, 5 MB each), Authorization: Bearer <FACE_SERVICE_TOKEN> when set
200 { "model_version": "buffalo_l+live",
      "faces": [ { "embedding": [512 floats], "liveness": 0.97, "liveness_status": "ok", "face_count": 1 } ] }
GET  /health
```

- `face_count` ignores small faces in the background (less than 20% of the largest face's area).
- `embedding` is only sent when exactly one face counts.
- `liveness_status` is `input_rejected` when the face is too close to the edge of the photo to check.

## Run locally (macOS)

```bash
cd face-service
/opt/homebrew/bin/python3.12 -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/uvicorn app:app --host 127.0.0.1 --port 8001
```

The first start downloads the models (about 300 MB) to `~/.insightface`. Then set `FACE_SERVICE_URL=http://127.0.0.1:8001`
in the API's `.env` and restart the API.

## Docker

`docker compose --profile prod up -d face` builds and starts it; set `FACE_SERVICE_URL=http://face:8001` in `.env`.
Models are kept in the `facemodels` volume.

## Licence

The InsightFace library is MIT, but the pretrained `buffalo_l` models are licensed for **non-commercial research
only**. Commercial use needs a licence from InsightFace or a different model.
