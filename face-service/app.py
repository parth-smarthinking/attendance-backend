"""Face service for the attendance API (FACE-02).

POST /v1/embed  multipart, 1-4 "images" (JPEG/PNG, 5 MB each)
  Authorization: Bearer <FACE_SERVICE_TOKEN>   (only when FACE_SERVICE_TOKEN is set)
  200 { "model_version": "...",
        "faces": [ { "embedding": [512 floats] | absent, "liveness": 0..1, "liveness_status": "ok" | "input_rejected",
                     "face_count": n }, ... ] }   one entry per image, in order
GET  /health    200 { "status": "ok", "model_version": "..." }

The API decides what a score means (thresholds live in its settings). This service only measures:
- face_count: faces in the photo, ignoring small background faces (area below SMALL_FACE_RATIO of the largest)
- embedding: ArcFace embedding of the largest face (L2-normalised), only when exactly one face counts
- liveness: probability that the largest face is a live person and not a photo or a screen
"""

from __future__ import annotations

import hmac
import logging
import os
import threading

import cv2
import numpy as np
from fastapi import FastAPI, File, Header, HTTPException, UploadFile
from insightface.app import FaceAnalysis

MODEL_PACK = os.getenv("FACE_MODEL_PACK", "buffalo_l")
MODEL_ROOT = os.getenv("FACE_MODEL_ROOT", "~/.insightface")
TOKEN = os.getenv("FACE_SERVICE_TOKEN") or None
MAX_IMAGES = 4
MAX_BYTES = 5 * 1024 * 1024
MAX_SIDE = 1280
DET_THRESH = float(os.getenv("FACE_DET_THRESH", "0.5"))
# A face smaller than this share of the largest face's area is treated as someone in the background.
SMALL_FACE_RATIO = float(os.getenv("FACE_SMALL_FACE_RATIO", "0.2"))
MODEL_VERSION = f"{MODEL_PACK}+live"[:20]

log = logging.getLogger("face-service")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")

# observe mode: an embedding is made even for a face that fails liveness, so the API sees both scores.
analysis = FaceAnalysis(name=MODEL_PACK, root=MODEL_ROOT, allowed_modules=["detection", "recognition"],
                        addons=["liveness"], liveness_mode="observe", providers=["CPUExecutionProvider"])
analysis.prepare(ctx_id=-1, det_thresh=DET_THRESH, det_size=(640, 640))
lock = threading.Lock()  # onnxruntime sessions are shared; one request at a time keeps memory flat

app = FastAPI(title="Attendance face service", docs_url=None, redoc_url=None)


def check_token(authorization: str | None) -> None:
    if TOKEN is None:
        return
    given = (authorization or "").removeprefix("Bearer ").strip()
    if not hmac.compare_digest(given.encode(), TOKEN.encode()):
        raise HTTPException(status_code=401, detail="Wrong or missing token")


def decode(data: bytes, n: int) -> np.ndarray:
    if not data:
        raise HTTPException(status_code=400, detail=f"Image {n} is empty")
    if len(data) > MAX_BYTES:
        raise HTTPException(status_code=413, detail=f"Image {n} is larger than 5 MB")
    img = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        raise HTTPException(status_code=400, detail=f"Image {n} is not a JPEG or PNG image")
    scale = MAX_SIDE / max(img.shape[:2])
    if scale < 1:
        img = cv2.resize(img, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
    return img


def area(face) -> float:
    x1, y1, x2, y2 = face.bbox
    return max(0.0, float(x2 - x1)) * max(0.0, float(y2 - y1))


def measure(img: np.ndarray) -> dict:
    with lock:
        faces = analysis.get(img)
    if not faces:
        return {"face_count": 0, "liveness": 0.0, "liveness_status": "no_face"}
    faces.sort(key=area, reverse=True)
    main = faces[0]
    count = sum(1 for f in faces if area(f) >= SMALL_FACE_RATIO * area(main))
    live = getattr(main, "liveness", None) or {}
    score = live.get("live_score")
    out = {
        "face_count": count,
        "liveness": round(float(score), 4) if score is not None else 0.0,
        "liveness_status": live.get("status", "ok"),
    }
    if count == 1 and main.normed_embedding is not None:
        out["embedding"] = [round(float(x), 6) for x in main.normed_embedding]
    return out


@app.get("/health")
def health() -> dict:
    return {"status": "ok", "model_version": MODEL_VERSION}


@app.post("/v1/embed")
async def embed(images: list[UploadFile] = File(...), authorization: str | None = Header(default=None)) -> dict:
    check_token(authorization)
    if not 1 <= len(images) <= MAX_IMAGES:
        raise HTTPException(status_code=400, detail=f"Send 1 to {MAX_IMAGES} images")
    faces = []
    for i, upload in enumerate(images, start=1):
        img = decode(await upload.read(MAX_BYTES + 1), i)
        faces.append(measure(img))
    log.info("embed images=%d faces=%s", len(images), [f["face_count"] for f in faces])
    return {"model_version": MODEL_VERSION, "faces": faces}
