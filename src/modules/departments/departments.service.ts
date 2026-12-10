import { Injectable } from '@nestjs/common';
import { Prisma, type Department } from '../../generated/prisma/client';
import { AppException } from '../../common/errors/app.exception';
import { pageOf, parseSort, skipTake } from '../../common/dto/pagination.dto';
import type { RequestMeta } from '../../common/utils/request';
import type { AuthUser } from '../../common/types/auth-user';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import type { CreateDepartmentDto, ListDepartmentsQuery, UpdateDepartmentDto } from './dto/department.dto';

const toDto = (d: Department) => ({ id: d.id, name: d.name, code: d.code, is_active: d.isActive });

@Injectable()
export class DepartmentsService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  async list(q: ListDepartmentsQuery, actor: AuthUser) {
    const where: Prisma.DepartmentWhereInput = {
      companyId: actor.companyId,
      ...(q.is_active !== undefined && { isActive: q.is_active }),
      ...(q.search && { OR: [{ name: { contains: q.search, mode: 'insensitive' } }, { code: { contains: q.search, mode: 'insensitive' } }] }),
    };
    const [rows, total] = await Promise.all([
      this.prisma.department.findMany({ where, orderBy: parseSort(q.sort, { name: 'name', code: 'code' }, [{ name: 'asc' }]), ...skipTake(q) }),
      this.prisma.department.count({ where }),
    ]);
    return pageOf(rows.map(toDto), total, q);
  }

  async create(dto: CreateDepartmentDto, actor: AuthUser, meta: RequestMeta) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const d = await tx.department.create({ data: { name: dto.name.trim(), code: dto.code.toUpperCase(), companyId: actor.companyId } });
        await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'CREATE', entityType: 'department', entityId: d.id, after: toDto(d), meta }, tx);
        return toDto(d);
      });
    } catch (e) {
      throw this.conflict(e);
    }
  }

  async update(id: string, dto: UpdateDepartmentDto, actor: AuthUser, meta: RequestMeta) {
    const before = await this.prisma.department.findFirst({ where: { id, companyId: actor.companyId } });
    if (!before) throw new AppException('NOT_FOUND', 'Department not found');
    try {
      return await this.prisma.$transaction(async (tx) => {
        const d = await tx.department.update({
          where: { id },
          data: { name: dto.name?.trim(), code: dto.code?.toUpperCase(), isActive: dto.is_active },
        });
        await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'UPDATE', entityType: 'department', entityId: id, before: toDto(before), after: toDto(d), meta }, tx);
        return toDto(d);
      });
    } catch (e) {
      throw this.conflict(e);
    }
  }

  private conflict(e: unknown): unknown {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
      return new AppException('CONFLICT', 'A department with this name or code already exists');
    }
    return e;
  }
}
