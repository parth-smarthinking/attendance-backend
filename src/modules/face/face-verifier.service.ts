import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import sharp from 'sharp';
import type { FaceResult } from '../../generated/prisma/client';
import { encryptionKey, open } from '../../common/utils/secret-box';
import type { Env } from '../../config/env.validation';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import { EMBEDDING_SIZE, FaceClientService } from './face-client.service';

/** A punch waits at most this long for the face service; after that it is accepted as NOT_CHECKED. */
const VERIFY_TIMEOUT_MS = 5_000;

export interface FaceCheck {
  result: FaceResult;
  /** cosine similarity to the reference, 0..1 (null when not checked) */
  score: number | null;
  liveness: number | null;
  /** set when the punch must be blocked */
  block?: { reason: 'FACE_MISMATCH' | 'LIVENESS_FAILED'; message: string };
  /** why the face was not checked (not enrolled, service down ...) */
  note?: string;
}

const unit = (v: ArrayLike<number>) => {
  const n = Math.sqrt(Array.from(v).reduce((a, x) => a + x * x, 0)) || 1;
  return Array.from(v, (x) => x / n);
};
const round3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * FACE-02..04: compares a punch selfie with the person's enrolled face.
 *   liveness < face_liveness_min      -> block LIVENESS_FAILED
 *   score < face_match_threshold      -> block FACE_MISMATCH
 *   score < face_suspicious_below     -> accept as LOW_CONFIDENCE (punch flagged SUSPICIOUS)
 *   otherwise                         -> MATCH
 * People without an ACTIVE profile, or when the face service is not set up or does not answer, are accepted as
 * NOT_CHECKED so a face-service outage never stops attendance.
 */
@Injectable()
export class FaceVerifierService {
  private readonly logger = new Logger(FaceVerifierService.name);

  constructor(
    private readonly db: PrismaService,
    private readonly face: FaceClientService,
    private readonly settings: SettingsService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  async verify(userId: string, selfie: Buffer): Promise<FaceCheck> {
    const profile = await this.db.faceProfile.findUnique({ where: { userId }, select: { status: true, embedding: true } });
    if (!profile || profile.status !== 'ACTIVE') return { result: 'NOT_CHECKED', score: null, liveness: null, note: 'not enrolled' };
    const keyB64 = this.config.get('DATA_ENCRYPTION_KEY', { infer: true });
    if (!this.face.configured || !keyB64) return { result: 'NOT_CHECKED', score: null, liveness: null, note: 'face service not configured' };

    let reference: number[];
    try {
      const plain = open(encryptionKey(keyB64), profile.embedding);
      reference = unit(new Float32Array(plain.buffer, plain.byteOffset, EMBEDDING_SIZE));
    } catch (err) {
      this.logger.error({ err, userId }, 'Face profile cannot be decrypted');
      return { result: 'NOT_CHECKED', score: null, liveness: null, note: 'face profile unreadable' };
    }

    let image: Buffer;
    try {
      image = await sharp(selfie, { limitInputPixels: 12_000_000 }).autoOrient().resize({ width: 1024, height: 1024, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 90 }).toBuffer();
    } catch {
      return { result: 'NOT_CHECKED', score: null, liveness: null, note: 'selfie unreadable' }; // the selfie check rejects it
    }

    let sample;
    try {
      sample = (await this.face.embed([image], VERIFY_TIMEOUT_MS)).faces[0];
    } catch {
      return { result: 'NOT_CHECKED', score: null, liveness: null, note: 'face service unavailable' };
    }

    const [threshold, suspicious, livenessMin] = await Promise.all([
      this.settings.get('face_match_threshold'), this.settings.get('face_suspicious_below'), this.settings.get('face_liveness_min'),
    ]);
    const liveness = round3(sample.liveness);
    if (sample.face_count === 0) {
      return { result: 'MISMATCH', score: 0, liveness, block: { reason: 'FACE_MISMATCH', message: 'No face was found in the selfie. Face the camera and try again' } };
    }
    if (sample.face_count > 1) {
      return { result: 'MISMATCH', score: 0, liveness, block: { reason: 'FACE_MISMATCH', message: 'More than one face is in the selfie. Only you should be in the photo' } };
    }
    if (liveness < livenessMin) {
      return { result: 'MISMATCH', score: null, liveness, block: { reason: 'LIVENESS_FAILED', message: 'The selfie looks like a photo of a photo or a screen. Take a live selfie' } };
    }
    const probe = unit(sample.embedding);
    const score = round3(Math.max(0, Math.min(1, probe.reduce((s, x, i) => s + x * reference[i], 0))));
    if (score < threshold) {
      return { result: 'MISMATCH', score, liveness, block: { reason: 'FACE_MISMATCH', message: 'Your face does not match the enrolled face' } };
    }
    return { result: score < suspicious ? 'LOW_CONFIDENCE' : 'MATCH', score, liveness };
  }
}
