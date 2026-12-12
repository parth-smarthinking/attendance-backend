import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import sharp from 'sharp';
import type { FaceResult, PunchType } from '../../generated/prisma/client';
import { encryptionKey, open, seal } from '../../common/utils/secret-box';
import type { Prisma } from '../../generated/prisma/client';
import { AuditService } from '../audit/audit.service';
import type { Env } from '../../config/env.validation';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { StorageService } from '../../infra/storage/storage.service';
import { SettingsService } from '../settings/settings.service';
import { EMBEDDING_SIZE, FaceClientService, type FaceSample } from './face-client.service';

/** A punch waits at most this long for the face service; after that it is accepted as NOT_CHECKED. */
const VERIFY_TIMEOUT_MS = 5_000;
type Tx = Prisma.TransactionClient;

/** What the selfie was compared with: the registered face (PROFILE). CHECK_IN is kept for punches saved before 2026-12-12. */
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
  /** First accepted check-in of someone with no registered face: save this selfie's face as theirs once the punch is accepted. */
  enrolFrom?: { embedding: number[]; modelVersion: string };
}

const unit = (v: ArrayLike<number>) => {
  const n = Math.sqrt(Array.from(v).reduce((a, x) => a + x * x, 0)) || 1;
  return Array.from(v, (x) => x / n);
};
const round3 = (n: number) => Math.round(n * 1000) / 1000;
const notChecked = (note: string, liveness: number | null = null): FaceCheck => ({ result: 'NOT_CHECKED', score: null, liveness, reference: null, note });

/**
 * FACE-02..04: compares a punch selfie with the person's registered face.
 *
 * Registered face (face_profiles, ACTIVE):
 *   - enrolled by an admin from 3 photos, or
 *   - taken from the person's first accepted check-in selfie: with no registered face, the earliest stored check-in
 *     selfie becomes it (after an admin reset, only check-ins after the reset count); with none at all, this check-in
 *     is only checked for one live face and, once accepted, becomes it (punch.service calls enrolFromSelfie).
 * Every check-in, check-out and break is then compared with it.
 *
 * Outcome (in this order, so a different person is told the face does not match):
 *   no face / more than one face                     -> block FACE_MISMATCH
 *   score < face_match_threshold                     -> block FACE_MISMATCH ("Face not matching")
 *   face too close to the edge, or liveness < face_liveness_min -> block LIVENESS_FAILED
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
    private readonly audit: AuditService,
  ) {}

  async verify(userId: string, selfie: Buffer, type: PunchType, at: Date = new Date()): Promise<FaceCheck> {
    if (!this.face.configured) return notChecked('face service not configured');
    const profile = await this.db.faceProfile.findUnique({ where: { userId }, select: { status: true, embedding: true, updatedAt: true } });
    if (profile?.status === 'ACTIVE') return this.againstProfile(userId, profile.embedding, selfie);
    return this.againstFirstSelfie(userId, selfie, type, at, profile?.status === 'RESET' ? profile.updatedAt : null);
  }

  private async againstProfile(userId: string, embedding: Uint8Array, selfie: Buffer): Promise<FaceCheck> {
    const key = this.key();
    if (!key) return notChecked('face service not configured');
    let reference: number[];
    try {
      const plain = open(key, embedding);
      reference = unit(new Float32Array(plain.buffer, plain.byteOffset, EMBEDDING_SIZE));
    } catch (err) {
      this.logger.error({ err, userId }, 'Face profile cannot be decrypted');
      return notChecked('face profile unreadable');
    }
    const image = await this.normalise(selfie);
    if (!image) return notChecked('selfie unreadable'); // the selfie check rejects it
    const result = await this.embed([image]);
    if (!result) return notChecked('face service unavailable');
    return this.compare(result.faces[0], reference, 'PROFILE');
  }

  /**
   * No registered face yet. The earliest stored check-in selfie (after a reset, the earliest since then) is the
   * person's face: it is saved as their registered face and this selfie is compared with it. With no such selfie,
   * a check-in is only checked for one live face and becomes the registered face once accepted.
   */
  private async againstFirstSelfie(userId: string, selfie: Buffer, type: PunchType, at: Date, since: Date | null): Promise<FaceCheck> {
    const image = await this.normalise(selfie);
    if (!image) return notChecked('selfie unreadable');
    const first = await this.firstCheckInSelfie(userId, at, since);
    const result = await this.embed(first ? [first, image] : [image]);
    if (!result) return notChecked('face service unavailable');
    const sample = result.faces[result.faces.length - 1];
    const ref = first ? result.faces[0] : null;
    if (ref && ref.face_count === 1 && ref.embedding?.length === EMBEDDING_SIZE) {
      const reference = unit(ref.embedding);
      await this.enrolFromSelfie(userId, reference, result.model_version);
      return this.compare(sample, reference, 'PROFILE');
    }
    const check = await this.compare(sample, null, null);
    if (check.block) return check;
    if (type !== 'CHECK_IN') return notChecked('no registered face and no usable check-in selfie', check.liveness);
    return { ...notChecked('first selfie; becomes the registered face', check.liveness), enrolFrom: { embedding: unit(sample.embedding), modelVersion: result.model_version } };
  }

  /** Saves a selfie's face as the person's registered face (no admin enrolment). Skipped if one appeared meanwhile. */
  async enrolFromSelfie(userId: string, embedding: number[], modelVersion: string, tx: Tx = this.db): Promise<void> {
    const key = this.key();
    if (!key || embedding.length !== EMBEDDING_SIZE) return;
    const before = await tx.faceProfile.findUnique({ where: { userId }, select: { status: true } });
    if (before?.status === 'ACTIVE') return;
    const data = {
      embedding: new Uint8Array(seal(key, Buffer.from(new Float32Array(unit(embedding)).buffer))),
      modelVersion: modelVersion.slice(0, 20), referencePhotoKeys: [], enrolledBy: null, enrolledAt: new Date(), status: 'ACTIVE' as const,
    };
    const row = await tx.faceProfile.upsert({ where: { userId }, create: { userId, ...data }, update: data });
    await this.audit.log({
      actorId: userId, action: 'FACE_ENROL', entityType: 'face_profile', entityId: row.id,
      after: { status: 'ACTIVE', model_version: row.modelVersion, source: 'FIRST_CHECK_IN_SELFIE' }, reason: 'Registered from the first check-in selfie',
    }, tx);
  }

  private key() {
    const keyB64 = this.config.get('DATA_ENCRYPTION_KEY', { infer: true });
    return keyB64 ? encryptionKey(keyB64) : null;
  }

  /** The person's earliest stored check-in selfie (since a reset, if any), up to this punch. */
  private async firstCheckInSelfie(userId: string, at: Date, since: Date | null): Promise<Buffer | null> {
    const rows = await this.db.punch.findMany({
      where: { userId, punchType: 'CHECK_IN', selfieKey: { not: null }, selfieDeletedAt: null, serverTime: { lte: at, ...(since && { gt: since }) } },
      orderBy: { serverTime: 'asc' }, take: 1, select: { selfieKey: true },
    });
    const key = rows[0]?.selfieKey;
    if (!key) return null;
    try {
      return await this.storage.get(key);
    } catch (err) {
      this.logger.warn({ err, userId }, 'First check-in selfie cannot be read');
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

  private async embed(images: Buffer[]) {
    try {
      return await this.face.embed(images, VERIFY_TIMEOUT_MS);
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
    // Compare first: someone else's face is told it does not match, whatever the liveness check says.
    const score = reference ? round3(Math.max(0, Math.min(1, unit(sample.embedding).reduce((s, x, i) => s + x * reference[i], 0)))) : null;
    if (score !== null && score < threshold) {
      return blocked('FACE_MISMATCH', 'Face not matching. This selfie does not match the registered face for this account', score);
    }
    if (sample.liveness_status === 'input_rejected') {
      return blocked('LIVENESS_FAILED', 'Your face is too close to the edge of the photo. Hold the phone a little further away and try again', score);
    }
    if (liveness < livenessMin) return blocked('LIVENESS_FAILED', 'The selfie looks like a photo of a photo or a screen. Take a live selfie', score);
    if (score === null) return { result: 'NOT_CHECKED', score: null, liveness, reference: null };

    return { result: score < suspicious ? 'LOW_CONFIDENCE' : 'MATCH', score, liveness, reference: kind };
  }
}
