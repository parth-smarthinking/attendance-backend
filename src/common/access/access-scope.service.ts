import { Global, Injectable, Module } from '@nestjs/common';
import type { Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { AppException } from '../errors/app.exception';
import type { AuthUser } from '../types/auth-user';

/**
 * The single place that turns the "T" / "O" cells of the BRD 3 permission
 * matrix into queries (acceptance: "Manager sees only their team on all
 * lists and reports"). Every list, report and detail endpoint for managers
 * must go through here; no module hand-rolls `managerId = me`.
 */
@Injectable()
export class AccessScopeService {
  constructor(private readonly prisma: PrismaService) {}

  isAdmin(actor: AuthUser): boolean {
    return actor.role === 'SUPER_ADMIN' || actor.role === 'ADMIN';
  }

  /** Where-clause on `User` selecting the people the actor may see. */
  userWhere(actor: AuthUser): Prisma.UserWhereInput {
    if (this.isAdmin(actor)) return { deletedAt: null };
    if (actor.role === 'MANAGER') return { deletedAt: null, managerId: actor.id };
    // EMPLOYEE: own record only
    return { deletedAt: null, id: actor.id };
  }

  /** For queries on tables with a `user` relation: `{ user: scope.relationWhere(actor) }`. */
  relationWhere(actor: AuthUser): Prisma.UserWhereInput {
    return this.userWhere(actor);
  }

  /** Raw-SQL variant: ids of users the actor may see, or null meaning "everyone". */
  async visibleUserIds(actor: AuthUser): Promise<string[] | null> {
    if (this.isAdmin(actor)) return null;
    const rows = await this.prisma.user.findMany({ where: this.userWhere(actor), select: { id: true } });
    return rows.map((r) => r.id);
  }

  /** 404 (not 403) when the target is outside the actor's scope: existence is not revealed (BRD 5.4 NOT_FOUND "or not visible"). */
  async assertCanViewUser(actor: AuthUser, userId: string): Promise<void> {
    if (this.isAdmin(actor)) return;
    const ok = await this.prisma.user.count({ where: { AND: [this.userWhere(actor), { id: userId }] } });
    if (!ok) throw new AppException('NOT_FOUND', 'Not found');
  }
}

@Global()
@Module({ providers: [AccessScopeService], exports: [AccessScopeService] })
export class AccessScopeModule {}
