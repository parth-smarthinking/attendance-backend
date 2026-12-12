import { Global, Injectable, Module } from '@nestjs/common';
import type { Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { AppException } from '../errors/app.exception';
import type { AuthUser } from '../types/auth-user';

/**
 * The single place that turns the "T" / "O" cells of the BRD 3 permission
 * matrix into queries: an Admin sees only the people under them on all lists,
 * reports and the live map; a Super Admin sees everyone. Every list, report and
 * detail endpoint must go through here; no module hand-rolls `managerId = me`.
 */
/** [P3] ORG-01: owns everything that existed before multi-company; its Super Admins manage the other companies. */
export const DEFAULT_COMPANY_ID = '00000000-0000-0000-0000-000000000001';

@Injectable()
export class AccessScopeService {
  constructor(private readonly prisma: PrismaService) {}

  /** Admin-tier role (Super Admin or Admin): may use the admin screens. What they see is `userWhere`. */
  isAdmin(actor: AuthUser): boolean {
    return actor.role === 'SUPER_ADMIN' || actor.role === 'ADMIN';
  }

  /** Super Admins see and track everyone in their company; Admins only the people under them. */
  seesEveryone(actor: AuthUser): boolean {
    return actor.role === 'SUPER_ADMIN';
  }

  /** [P3] ORG-01: where-clause for setup tables (sites, shifts, departments ...): the actor's company only. */
  company(actor: AuthUser): { companyId: string } {
    return { companyId: actor.companyId };
  }

  /**
   * Where-clause on `User` selecting the people the actor may see (always within their own company):
   * Super Admin everyone, Admin the people under them (`manager_id`), Employee themself.
   */
  userWhere(actor: AuthUser): Prisma.UserWhereInput {
    if (this.seesEveryone(actor)) return { deletedAt: null, companyId: actor.companyId };
    if (actor.role === 'ADMIN') return { deletedAt: null, companyId: actor.companyId, managerId: actor.id };
    // EMPLOYEE: own record only
    return { deletedAt: null, id: actor.id };
  }

  /** Where-clause on `User` for the people who oversee `employee`: their company's Super Admins and their own admin. */
  overseersWhere(employee: { companyId: string; managerId: string | null }): Prisma.UserWhereInput {
    return {
      deletedAt: null, status: 'ACTIVE', companyId: employee.companyId,
      OR: [{ role: 'SUPER_ADMIN' }, ...(employee.managerId ? [{ id: employee.managerId, role: 'ADMIN' as const }] : [])],
    };
  }

  /** For queries on tables with a `user` relation: `{ user: scope.relationWhere(actor) }`. */
  relationWhere(actor: AuthUser): Prisma.UserWhereInput {
    return this.userWhere(actor);
  }

  /**
   * Raw-SQL variant: ids of users the actor may see, or null meaning "everyone". Super Admins get null only while
   * there is a single company (the common on-premise case), so raw queries stay cheap there.
   */
  async visibleUserIds(actor: AuthUser): Promise<string[] | null> {
    if (this.seesEveryone(actor) && !(await this.multiCompany())) return null;
    const rows = await this.prisma.user.findMany({ where: this.userWhere(actor), select: { id: true } });
    return rows.map((r) => r.id);
  }

  /** True once a second company exists (cached for a minute). */
  async multiCompany(): Promise<boolean> {
    if (this.companies && this.companies.at > Date.now() - 60_000) return this.companies.many;
    const many = (await this.prisma.company.count()) > 1;
    this.companies = { many, at: Date.now() };
    return many;
  }
  private companies?: { many: boolean; at: number };

  /** Forget the cached company count (after a company is created). */
  resetCompanyCache() {
    this.companies = undefined;
  }

  /** 404 (not 403) when the target is outside the actor's scope: existence is not revealed (BRD 5.4 NOT_FOUND "or not visible"). */
  async assertCanViewUser(actor: AuthUser, userId: string): Promise<void> {
    const ok = await this.prisma.user.count({ where: { AND: [this.userWhere(actor), { id: userId }] } });
    if (!ok) throw new AppException('NOT_FOUND', 'Not found');
  }
}

@Global()
@Module({ providers: [AccessScopeService], exports: [AccessScopeService] })
export class AccessScopeModule {}
