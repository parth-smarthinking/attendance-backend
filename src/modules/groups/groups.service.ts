import { Injectable } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { AccessScopeService } from '../../common/access/access-scope.service';
import { pageOf, parseSort, skipTake } from '../../common/dto/pagination.dto';
import { AppException } from '../../common/errors/app.exception';
import type { AuthUser } from '../../common/types/auth-user';
import type { RequestMeta } from '../../common/utils/request';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import type { CreateGroupDto, ListGroupsQuery, SetMembersDto, UpdateGroupDto } from './groups.dto';

const include = {
  owner: { select: { id: true, fullName: true, employeeCode: true } },
  _count: { select: { members: { where: { deletedAt: null } } } },
} satisfies Prisma.UserGroupInclude;
type Row = Prisma.UserGroupGetPayload<{ include: typeof include }>;

const toDto = (g: Row) => ({
  id: g.id, name: g.name, description: g.description, member_count: g._count.members,
  owner: { id: g.owner.id, full_name: g.owner.fullName, employee_code: g.owner.employeeCode },
  created_at: g.createdAt,
});

/**
 * An admin's groups of their own employees (for example by team or project): organising and filtering only, access
 * still follows who works under whom. Admins manage their own groups; Super Admins see and manage every group.
 */
@Injectable()
export class GroupsService {
  constructor(private readonly prisma: PrismaService, private readonly scope: AccessScopeService, private readonly audit: AuditService) {}

  private where(actor: AuthUser): Prisma.UserGroupWhereInput {
    return { companyId: actor.companyId, ...(!this.scope.seesEveryone(actor) && { ownerId: actor.id }) };
  }

  async list(q: ListGroupsQuery, actor: AuthUser) {
    const where: Prisma.UserGroupWhereInput = {
      ...this.where(actor),
      ...(q.owner_id && { ownerId: q.owner_id }),
      ...(q.search && { name: { contains: q.search, mode: 'insensitive' } }),
    };
    const [rows, total] = await Promise.all([
      this.prisma.userGroup.findMany({ where, include, orderBy: parseSort(q.sort, { name: 'name', created_at: 'createdAt' }, [{ name: 'asc' }]), ...skipTake(q) }),
      this.prisma.userGroup.count({ where }),
    ]);
    return pageOf(rows.map(toDto), total, q);
  }

  async get(id: string, actor: AuthUser) {
    const g = await this.require(id, actor);
    const members = await this.prisma.user.findMany({
      where: { groupId: id, deletedAt: null }, orderBy: { employeeCode: 'asc' },
      select: { id: true, employeeCode: true, fullName: true, status: true, designation: true },
    });
    return { ...toDto(g), members: members.map((m) => ({ id: m.id, employee_code: m.employeeCode, full_name: m.fullName, status: m.status, designation: m.designation })) };
  }

  async create(dto: CreateGroupDto, actor: AuthUser, meta: RequestMeta) {
    const ownerId = this.scope.seesEveryone(actor) && dto.owner_id ? dto.owner_id : actor.id;
    if (dto.owner_id && dto.owner_id !== actor.id && !this.scope.seesEveryone(actor)) throw new AppException('FORBIDDEN', 'You can only create your own groups');
    if (!(await this.prisma.user.count({ where: { id: ownerId, companyId: actor.companyId, deletedAt: null, status: 'ACTIVE', role: { in: ['ADMIN', 'SUPER_ADMIN'] } } }))) {
      throw new AppException('VALIDATION_ERROR', 'owner_id must be an active admin', { fields: [{ field: 'owner_id', message: 'Choose an active admin' }] });
    }
    return this.write(() => this.prisma.$transaction(async (tx) => {
      const g = await tx.userGroup.create({ data: { name: dto.name.trim(), description: dto.description?.trim() || null, ownerId, companyId: actor.companyId }, include });
      await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'CREATE', entityType: 'user_group', entityId: g.id, after: toDto(g), meta }, tx);
      return toDto(g);
    }));
  }

  async update(id: string, dto: UpdateGroupDto, actor: AuthUser, meta: RequestMeta) {
    const before = await this.require(id, actor);
    return this.write(() => this.prisma.$transaction(async (tx) => {
      const g = await tx.userGroup.update({
        where: { id }, include,
        data: { name: dto.name?.trim(), description: dto.description === undefined ? undefined : dto.description?.trim() || null },
      });
      await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'UPDATE', entityType: 'user_group', entityId: id, before: toDto(before), after: toDto(g), meta }, tx);
      return toDto(g);
    }));
  }

  /** Deleting a group only ungroups its members. */
  async remove(id: string, actor: AuthUser, meta: RequestMeta) {
    const before = await this.require(id, actor);
    await this.prisma.$transaction(async (tx) => {
      await tx.userGroup.delete({ where: { id } });
      await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'DELETE', entityType: 'user_group', entityId: id, before: toDto(before), meta }, tx);
    });
  }

  /** Replaces the members. Everyone in the group must work under the group's admin. */
  async setMembers(id: string, dto: SetMembersDto, actor: AuthUser, meta: RequestMeta) {
    const g = await this.require(id, actor);
    const eligible = await this.prisma.user.findMany({
      where: { id: { in: dto.user_ids }, managerId: g.ownerId, deletedAt: null, companyId: actor.companyId }, select: { id: true },
    });
    if (eligible.length !== dto.user_ids.length) {
      const ok = new Set(eligible.map((u) => u.id));
      throw new AppException('VALIDATION_ERROR', 'Only employees who work under this group\'s admin can be added', {
        fields: [{ field: 'user_ids', message: 'Some people do not work under this admin' }], user_ids: dto.user_ids.filter((u) => !ok.has(u)),
      });
    }
    await this.prisma.$transaction(async (tx) => {
      const before = (await tx.user.findMany({ where: { groupId: id, deletedAt: null }, select: { id: true } })).map((u) => u.id);
      await tx.user.updateMany({ where: { groupId: id, id: { notIn: dto.user_ids } }, data: { groupId: null } });
      await tx.user.updateMany({ where: { id: { in: dto.user_ids } }, data: { groupId: id } });
      await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'UPDATE', entityType: 'user_group', entityId: id, before: { members: before }, after: { members: dto.user_ids }, reason: 'Members changed', meta }, tx);
    });
    return this.get(id, actor);
  }

  private async require(id: string, actor: AuthUser): Promise<Row> {
    const g = await this.prisma.userGroup.findFirst({ where: { id, ...this.where(actor) }, include });
    if (!g) throw new AppException('NOT_FOUND', 'Group not found');
    return g;
  }

  private async write<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new AppException('CONFLICT', 'You already have a group with this name', { field: 'name' });
      }
      throw e;
    }
  }
}
