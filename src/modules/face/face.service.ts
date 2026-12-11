import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import sharp from 'sharp';
import type { FaceProfile } from '../../generated/prisma/client';
import { AccessScopeService } from '../../common/access/access-scope.service';
import { AppException } from '../../common/errors/app.exception';
import type { AuthUser } from '../../common/types/auth-user';
import type { RequestMeta } from '../../common/utils/request';
import { encryptionKey, seal } from '../../common/utils/secret-box';
import type { Env } from '../../config/env.validation';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { SettingsService } from '../settings/settings.service';
import { sniffImage } from '../users/users.service';
import { EMBEDDING_SIZE, FaceClientService } from './face-client.service';

export const ENROL_PHOTOS = 3;
export const MAX_PHOTO_BYTES = 5 * 1024 * 1024;

const norm = (v: number[]) => Math.sqrt(v.reduce((a, x) => a + x * x, 0));
const unit = (v: number[]) => { const n = norm(v) || 1; return v.map((x) => x / n); };
/** Dot product of two unit vectors = cosine similarity. */
const dot = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i], 0);

const toDto = (p: FaceProfile | null) => p ? ({
  status: p.status, model_version: p.modelVersion, enrolled_by: p.enrolledBy, enrolled_at: p.enrolledAt, updated_at: p.updatedAt,
}) : { status: 'NOT_ENROLLED' as const, model_version: null, enrolled_by: null, enrolled_at: null, updated_at: null };

/**
 * FACE-01 / FACE-05 / BRD 10.3: enrol and reset a person's reference face.
 * Enrolment is done under admin supervision, so the admin's call is the approval: the profile is ACTIVE at once and
 * the 3 reference photos are never stored (FACE-05 keeps raw photos only until approval). Only the averaged
 * embedding is kept, encrypted with DATA_ENCRYPTION_KEY.
 */
@Injectable()
export class FaceService {
  constructor(
    private readonly db: PrismaService,
    private readonly scope: AccessScopeService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
    private readonly face: FaceClientService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  async status(userId: string, actor: AuthUser) {
    await this.findUser(userId, actor);
    return toDto(await this.db.faceProfile.findUnique({ where: { userId } }));
  }

  async enrol(userId: string, files: Express.Multer.File[], actor: AuthUser, meta: RequestMeta) {
    const user = await this.findUser(userId, actor);
    if (files.length !== ENROL_PHOTOS) {
      throw new AppException('VALIDATION_ERROR', `Exactly ${ENROL_PHOTOS} photos are required`, { fields: ['photos'] });
    }
    const keyB64 = this.config.get('DATA_ENCRYPTION_KEY', { infer: true });
    if (!keyB64) throw new AppException('SERVICE_UNAVAILABLE', 'Face enrolment needs DATA_ENCRYPTION_KEY to be configured on the server');
    const images = await Promise.all(files.map((f, i) => this.normalise(f, i + 1)));

    const result = await this.face.embed(images);
    const [threshold, livenessMin] = await Promise.all([this.settings.get('face_match_threshold'), this.settings.get('face_liveness_min')]);
    result.faces.forEach((f, i) => {
      if (f.face_count === 0) throw new AppException('VALIDATION_ERROR', `No face was found in photo ${i + 1}`, { fields: ['photos'], photo: i + 1 });
      if (f.face_count > 1) throw new AppException('VALIDATION_ERROR', `Photo ${i + 1} has more than one face`, { fields: ['photos'], photo: i + 1 });
      if (f.liveness_status === 'input_rejected') throw new AppException('VALIDATION_ERROR', `In photo ${i + 1} the face is too close to the edge. Step back so the whole face and some space around it fit in the photo`, { fields: ['photos'], photo: i + 1 });
      if (f.liveness < livenessMin) throw new AppException('LIVENESS_FAILED', `Photo ${i + 1} looks like a photo of a photo or a screen`, { photo: i + 1 });
    });
    const vectors = result.faces.map((f) => unit(f.embedding));
    for (let a = 0; a < vectors.length; a++) {
      for (let b = a + 1; b < vectors.length; b++) {
        if (dot(vectors[a], vectors[b]) < threshold) {
          throw new AppException('VALIDATION_ERROR', 'The photos do not look like the same person. Take all 3 again.', { fields: ['photos'] });
        }
      }
    }
    // Reference = normalised mean of the unit embeddings, stored as float32 (2 KB) and encrypted.
    const mean = unit(Array.from({ length: EMBEDDING_SIZE }, (_, i) => vectors.reduce((s, v) => s + v[i], 0) / vectors.length));
    const sealed = new Uint8Array(seal(encryptionKey(keyB64), Buffer.from(new Float32Array(mean).buffer)));

    return this.db.$transaction(async (tx) => {
      const before = await tx.faceProfile.findUnique({ where: { userId } });
      const data = { embedding: sealed, modelVersion: result.model_version, referencePhotoKeys: [], enrolledBy: actor.id, enrolledAt: new Date(), status: 'ACTIVE' as const };
      const row = await tx.faceProfile.upsert({ where: { userId }, create: { userId, ...data }, update: data });
      await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: before ? 'FACE_RE_ENROL' : 'FACE_ENROL', entityType: 'face_profile',
        entityId: row.id, before: before && toDto(before), after: { ...toDto(row), user_id: user.id, employee_code: user.employeeCode }, meta }, tx);
      return toDto(row);
    });
  }

  async reset(userId: string, reason: string | undefined, actor: AuthUser, meta: RequestMeta) {
    const user = await this.findUser(userId, actor);
    const before = await this.db.faceProfile.findUnique({ where: { userId } });
    if (!before || before.status === 'RESET') throw new AppException('NOT_FOUND', 'This person has no face profile to reset');
    return this.db.$transaction(async (tx) => {
      // The embedding is wiped; the row stays as a record of who enrolled and reset it.
      const row = await tx.faceProfile.update({ where: { userId }, data: { status: 'RESET', embedding: new Uint8Array(0), referencePhotoKeys: [] } });
      await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'FACE_RESET', entityType: 'face_profile', entityId: row.id,
        before: toDto(before), after: { ...toDto(row), user_id: user.id, employee_code: user.employeeCode }, reason: reason ?? null, meta }, tx);
      return toDto(row);
    });
  }

  private async findUser(id: string, actor: AuthUser) {
    const user = await this.db.user.findFirst({ where: { AND: [{ id }, this.scope.userWhere(actor)] }, select: { id: true, employeeCode: true } });
    if (!user) throw new AppException('NOT_FOUND', 'User not found');
    return user;
  }

  /** Same checks as a selfie: JPEG/PNG by content, then re-encoded (drops metadata, caps the size). */
  private async normalise(file: Express.Multer.File, n: number): Promise<Buffer> {
    if (!file.size) throw new AppException('VALIDATION_ERROR', `Photo ${n} is empty`, { fields: ['photos'] });
    if (file.size > MAX_PHOTO_BYTES) throw new AppException('VALIDATION_ERROR', `Photo ${n} must be 5 MB or smaller`, { fields: ['photos'] });
    if (!sniffImage(file.buffer)) throw new AppException('VALIDATION_ERROR', `Photo ${n} must be a JPEG or PNG image`, { fields: ['photos'] });
    try {
      return await sharp(file.buffer, { limitInputPixels: 24_000_000 }).autoOrient().resize({ width: 1024, height: 1024, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 90 }).toBuffer();
    } catch {
      throw new AppException('VALIDATION_ERROR', `Photo ${n} could not be read as an image`, { fields: ['photos'] });
    }
  }
}
