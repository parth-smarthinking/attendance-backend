import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import sharp from 'sharp';
import type { FaceResult, PunchType } from '../../generated/prisma/client';
import { encryptionKey, open } from '../../common/utils/secret-box';
import type { Env } from '../../config/env.validation';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { StorageService } from '../../infra/storage/storage.service';
import { SettingsService } from '../settings/settings.service';
import { EMBEDDING_SIZE, FaceClientService, type FaceSample } from './face-client.service';

/** A punch waits at most this long for the face service; after that it is accepted as NOT_CHECKED. */
const VERIFY_TIMEOUT_MS = 5_000;

/** What the selfie was compared with: the enrolled face, or (no enrolment) the same day's check-in selfie. */
export type FaceReference = 'PROFILE' | 'CHECK_IN';

export interface FaceCheck {
  result: FaceResult;
  /** cosine similarity to the reference, 0..1 (null when not checked) */
  score: number | null;
  liveness: number | null;
  reference: FaceReference | null;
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
const notChecked = (note: string, liveness: number | null = null): FaceCheck => ({ result: 'NOT_CHECKED', score: null, liveness, reference: null, note });

/**
 * FACE-02..04: compares a punch selfie with a reference face.
 *
 * Reference:
 *   - ACTIVE face profile (enrolled by an admin)            -> every punch is compared with it
 *   - no profile: check-in                                   -> only checked for one live face (nothing to compare with yet)
 *   - no profile: check-out / break                          -> compared with the selfie of the open day's check-in
 *
 * Outcome:
 *   no face / more than one face                     -> block FACE_MISMATCH
 *   liveness < face_liveness_min                     -> block LIVENESS_FAILED
 *   score < face_match_threshold                     -> block FACE_MISMATCH
 *   score < face_suspicious_below                    -> accept as LOW_CONFIDENCE (punch flagged SUSPICIOUS)
 *   otherwise                                        -> MATCH
 * When the face service is not set up or does not answer, or there is no usable reference, the punch is accepted
 * as NOT_CHECKED so a face-service outage never stops attendance.
 */
@Injectable()
export class FaceVerifierService {
  private readonly logger = new Logger(FaceVerifierService.name);

  constructor(
    private readonly db: PrismaService,
    private readonly face: FaceClientService,
    private readonly settings: SettingsService,
    private readonly storage: StorageService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  async verify(userId: string, selfie: Buffer, type: PunchType, at: Date = new Date()): Promise<FaceCheck> {
    if (!this.face.configured) return notChecked('face service not configured');
    const profile = await this.db.faceProfile.findUnique({ where: { userId }, select: { status: true, embedding: true } });
    if (profile?.status === 'ACTIVE') return this.againstProfile(userId, profile.embedding, selfie);
    return this.againstCheckIn(userId, selfie, type, at);
  }

  private async againstProfile(userId: string, embedding: Uint8Array, selfie: Buffer): Promise<FaceCheck> {
    const keyB64 = this.config.get('DATA_ENCRYPTION_KEY', { infer: true });
    if (!keyB64) return notChecked('face service not configured');
    let reference: number[];
    try {
      const plain = open(encryptionKey(keyB64), embedding);
      reference = unit(new Float32Array(plain.buffer, plain.byteOffset, EMBEDDING_SIZE));
    } catch (err) {
      this.logger.error({ err, userId }, 'Face profile cannot be decrypted');
      return notChecked('face profile unreadable');
    }
    const image = await this.normalise(selfie);
    if (!image) return notChecked('selfie unreadable'); // the selfie check rejects it
    const faces = await this.embed([image]);
    if (!faces) return notChecked('face service unavailable');
    return this.compare(faces[0], reference, 'PROFILE');
  }

  /** No enrolled face: the check-out (or break) selfie must be the person who checked in. */
  private async againstCheckIn(userId: string, selfie: Buffer, type: PunchType, at: Date): Promise<FaceCheck> {
    const image = await this.normalise(selfie);
    if (!image) return notChecked('selfie unreadable');
    const checkIn = type === 'CHECK_IN' ? null : await this.checkInSelfie(userId, at);
    const faces = await this.embed(checkIn ? [checkIn, image] : [image]);
    if (!faces) return notChecked('face service unavailable');
    const sample = faces[faces.length - 1];

    const reference = checkIn ? faces[0] : null;
    if (!reference || reference.face_count !== 1 || !reference.embedding) {
      // Nothing to compare with: still refuse a selfie without exactly one live face.
      const check = await this.compare(sample, null, null);
      return check.block ? check : notChecked(type === 'CHECK_IN' ? 'not enrolled; compared at check-out' : 'not enrolled; no usable check-in selfie', check.liveness);
    }
    return this.compare(sample, unit(reference.embedding), 'CHECK_IN');
  }

  /** The selfie of the check-in this punch belongs to (latest open day), or null. */
  private async checkInSelfie(userId: string, at: Date): Promise<Buffer | null> {
    const day = await this.db.attendanceDay.findFirst({
      where: { userId, checkInPunchId: { not: null }, checkInAt: { lte: at }, isFinalized: false, OR: [{ checkOutAt: null }, { isAutoCheckout: true }] },
      orderBy: { attendanceDate: 'desc' },
      select: { checkInPunch: { select: { selfieKey: true, selfieDeletedAt: true } } },
    });
    const key = day?.checkInPunch?.selfieDeletedAt ? null : day?.checkInPunch?.selfieKey;
    if (!key) return null;
    try {
      return await this.storage.get(key);
    } catch (err) {
      this.logger.warn({ err, userId }, 'Check-in selfie cannot be read');
      return null;
    }
  }

  private async normalise(selfie: Buffer): Promise<Buffer | null> {
    try {
      return await sharp(selfie, { limitInputPixels: 12_000_000 }).autoOrient().resize({ width: 1024, height: 1024, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 90 }).toBuffer();
    } catch {
      return null;
    }
  }

  private async embed(images: Buffer[]): Promise<FaceSample[] | null> {
    try {
      return (await this.face.embed(images, VERIFY_TIMEOUT_MS)).faces;
    } catch {
      return null;
    }
  }

  /** Applies the settings to one selfie; with no reference only the face count and liveness are checked. */
  private async compare(sample: FaceSample, reference: number[] | null, kind: FaceReference | null): Promise<FaceCheck> {
    const [threshold, suspicious, livenessMin] = await Promise.all([
      this.settings.get('face_match_threshold'), this.settings.get('face_suspicious_below'), this.settings.get('face_liveness_min'),
    ]);
    const liveness = round3(sample.liveness);
    const blocked = (reason: 'FACE_MISMATCH' | 'LIVENESS_FAILED', message: string, score: number | null = 0): FaceCheck =>
      ({ result: 'MISMATCH', score, liveness, reference: kind, block: { reason, message } });
    if (sample.face_count === 0) return blocked('FACE_MISMATCH', 'No face was found in the selfie. Face the camera and try again');
    if (sample.face_count > 1) return blocked('FACE_MISMATCH', 'More than one face is in the selfie. Only you should be in the photo');
    if (sample.liveness_status === 'input_rejected') {
      return blocked('LIVENESS_FAILED', 'Your face is too close to the edge of the photo. Hold the phone a little further away and try again', null);
    }
    if (liveness < livenessMin) return blocked('LIVENESS_FAILED', 'The selfie looks like a photo of a photo or a screen. Take a live selfie', null);
    if (!reference) return { result: 'NOT_CHECKED', score: null, liveness, reference: null };

    const probe = unit(sample.embedding);
    const score = round3(Math.max(0, Math.min(1, probe.reduce((s, x, i) => s + x * reference[i], 0))));
    if (score < threshold) {
      return blocked('FACE_MISMATCH', kind === 'CHECK_IN' ? 'Your face does not match your check-in selfie' : 'Your face does not match the enrolled face', score);
    }
    return { result: score < suspicious ? 'LOW_CONFIDENCE' : 'MATCH', score, liveness, reference: kind };
  }
}
