import { Injectable } from '@nestjs/common';
import { AccessScopeService } from '../../common/access/access-scope.service';
import { AppException } from '../../common/errors/app.exception';
import type { AuthUser } from '../../common/types/auth-user';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { SIGNED_URL_TTL_S, StorageService } from '../../infra/storage/storage.service';

/**
 * SLF-04 / NFR-06: buckets are private; a file is reachable only through a
 * 5-minute signed URL issued here after a role + ownership check. The key must
 * match a database record, so the endpoint cannot be used to sign arbitrary paths.
 */
@Injectable()
export class FilesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly scope: AccessScopeService,
  ) {}

  async signedUrl(actor: AuthUser, key: string) {
    const ownerId = await this.ownerOf(key);
    if (!ownerId) throw new AppException('NOT_FOUND', 'File not found');
    // selfies / photos: Admin all, Manager own team (T), Employee own (O)
    if (ownerId !== actor.id) await this.scope.assertCanViewUser(actor, ownerId);
    const filename = key.startsWith('leave-attachments/') ? 'leave-attachment.' + key.split('.').at(-1) : undefined;
    return { url: await this.storage.signedGetUrl(key, filename), expires_in: SIGNED_URL_TTL_S };
  }

  /** Who owns the file, or null when the key is not a known, live file. */
  private async ownerOf(key: string): Promise<string | null> {
    if (key.startsWith('selfies/')) {
      const p = await this.prisma.punch.findFirst({ where: { selfieKey: key, selfieDeletedAt: null }, select: { userId: true } });
      return p?.userId ?? null;
    }
    if (key.startsWith('leave-attachments/')) {
      const leave = await this.prisma.leaveRequest.findFirst({ where: { attachmentKey: key }, select: { userId: true } });
      return leave?.userId ?? null;
    }
    if (key.startsWith('profiles/')) {
      const u = await this.prisma.user.findFirst({ where: { profilePhotoKey: key, deletedAt: null }, select: { id: true } });
      return u?.id ?? null;
    }
    return null; // exports are handed out by GET /reports/exports/:id, which checks the requester
  }
}
