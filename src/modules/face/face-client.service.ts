import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppException } from '../../common/errors/app.exception';
import type { Env } from '../../config/env.validation';

export const EMBEDDING_SIZE = 512;

export interface FaceSample {
  embedding: number[]; liveness: number; face_count: number;
  /** 'input_rejected' = the face is too close to the edge of the photo for the liveness check */
  liveness_status?: string;
}
export interface EmbedResult { model_version: string; faces: FaceSample[] }

const TIMEOUT_MS = 20_000;

/**
 * FACE-02: client for the self-hosted face service (InsightFace / ArcFace, Python). Contract:
 *
 *   POST {FACE_SERVICE_URL}/v1/embed   multipart, one or more `images` (JPEG/PNG)
 *   Authorization: Bearer {FACE_SERVICE_TOKEN}   (when set)
 *   200 { "model_version": "buffalo_l+live", "faces": [ { "embedding": [512 floats], "liveness": 0..1, "liveness_status": "ok", "face_count": n } ] }
 *   The service is in face-service/ (Python, InsightFace).
 *
 * One `faces` entry per image, in order. `face_count` is how many faces were found in that image.
 */
@Injectable()
export class FaceClientService {
  private readonly logger = new Logger(FaceClientService.name);

  constructor(private readonly config: ConfigService<Env, true>) {}

  get configured(): boolean { return !!this.config.get('FACE_SERVICE_URL', { infer: true }); }

  async embed(images: Buffer[], timeoutMs = TIMEOUT_MS): Promise<EmbedResult> {
    const base = this.config.get('FACE_SERVICE_URL', { infer: true });
    if (!base) throw new AppException('SERVICE_UNAVAILABLE', 'Face recognition is not set up on this server (FACE_SERVICE_URL)');
    const form = new FormData();
    images.forEach((img, i) => form.append('images', new Blob([new Uint8Array(img)], { type: 'image/jpeg' }), `face-${i + 1}.jpg`));
    const token = this.config.get('FACE_SERVICE_TOKEN', { infer: true });
    let res: Response;
    try {
      res = await fetch(new URL('v1/embed', base.endsWith('/') ? base : base + '/'), {
        method: 'POST', body: form, signal: AbortSignal.timeout(timeoutMs),
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      });
    } catch (err) {
      this.logger.warn({ err }, 'Face service did not answer');
      throw new AppException('SERVICE_UNAVAILABLE', 'The face recognition service is not answering. Try again later.');
    }
    if (!res.ok) {
      this.logger.warn({ status: res.status }, 'Face service returned an error');
      throw new AppException('SERVICE_UNAVAILABLE', 'The face recognition service could not process the photos. Try again later.');
    }
    const body = (await res.json().catch(() => null)) as Partial<EmbedResult> | null;
    const faces = body?.faces;
    if (!body || typeof body.model_version !== 'string' || !body.model_version || body.model_version.length > 20
        || !Array.isArray(faces) || faces.length !== images.length
        || !faces.every((f) => f && Number.isFinite(f.liveness) && Number.isInteger(f.face_count)
          && (f.face_count !== 1 || (Array.isArray(f.embedding) && f.embedding.length === EMBEDDING_SIZE && f.embedding.every(Number.isFinite))))) {
      this.logger.warn('Face service answer does not match the expected format');
      throw new AppException('SERVICE_UNAVAILABLE', 'The face recognition service gave an unexpected answer.');
    }
    return body as EmbedResult;
  }
}
