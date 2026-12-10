import { Body, Controller, Get, Injectable, Module, Param, Patch, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsBoolean, IsOptional, IsString, Length, Matches, ValidateNested } from 'class-validator';
import { Prisma, type Company } from '../../generated/prisma/client';
import { AccessScopeService, DEFAULT_COMPANY_ID } from '../../common/access/access-scope.service';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Meta } from '../../common/decorators/request-meta.decorator';
import { Roles, WEB_ROLES_ALL } from '../../common/decorators/roles.decorator';
import { AppException } from '../../common/errors/app.exception';
import type { AuthUser } from '../../common/types/auth-user';
import type { RequestMeta } from '../../common/utils/request';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { CreateUserDto } from '../users/dto/user.dto';
import { UsersModule } from '../users/users.module';
import { UsersService } from '../users/users.service';

class FirstAdminDto {
  @IsString() @Matches(/^[A-Za-z0-9_-]{1,30}$/, { message: 'employee_code must be 1-30 letters, digits, - or _' }) employee_code!: string;
  @IsString() @Length(1, 120) full_name!: string;
  @IsString() @Length(8, 20) phone!: string;
  @IsString() @Length(3, 150) email!: string;
}

export class CreateCompanyDto {
  @IsString() @Matches(/^[A-Za-z0-9_-]{2,20}$/, { message: 'code must be 2-20 letters, digits, - or _' }) code!: string;
  @IsString() @Length(1, 120) name!: string;
  /** the company's first Super Admin, who then sets up its sites, shifts and people */
  @ValidateNested() @Type(() => FirstAdminDto) super_admin!: FirstAdminDto;
}

export class UpdateCompanyDto {
  @IsOptional() @IsString() @Length(1, 120) name?: string;
  @IsOptional() @IsBoolean() is_active?: boolean;
}

const toDto = (c: Company, people?: number) => ({
  id: c.id, code: c.code, name: c.name, is_active: c.isActive, is_default: c.id === DEFAULT_COMPANY_ID, created_at: c.createdAt,
  ...(people !== undefined && { people }),
});

/**
 * ORG-01: several companies on one server. Every person and setup record belongs to one company and every list,
 * report and lookup is limited to the caller's company. The Super Admins of the default company manage companies.
 */
@Injectable()
export class CompaniesService {
  constructor(
    private readonly db: PrismaService,
    private readonly users: UsersService,
    private readonly audit: AuditService,
    private readonly scope: AccessScopeService,
  ) {}

  async current(actor: AuthUser) {
    return toDto(await this.db.company.findUniqueOrThrow({ where: { id: actor.companyId } }));
  }

  async list(actor: AuthUser) {
    this.assertOwner(actor);
    const rows = await this.db.company.findMany({ orderBy: [{ isActive: 'desc' }, { name: 'asc' }], include: { _count: { select: { users: { where: { deletedAt: null } } } } } });
    return rows.map((c) => toDto(c, c._count.users));
  }

  async create(dto: CreateCompanyDto, actor: AuthUser, meta: RequestMeta) {
    this.assertOwner(actor);
    let company: Company;
    try {
      company = await this.db.$transaction(async (tx) => {
        const c = await tx.company.create({ data: { code: dto.code.toUpperCase(), name: dto.name.trim() } });
        await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'CREATE', entityType: 'company', entityId: c.id, after: toDto(c), meta }, tx);
        return c;
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') throw new AppException('CONFLICT', 'A company with this code already exists');
      throw e;
    }
    try {
      // Created as if by a Super Admin of the new company, so it lands there.
      const admin = await this.users.create(
        { ...dto.super_admin, role: 'SUPER_ADMIN', is_attendance_tracked: false } as CreateUserDto,
        { ...actor, companyId: company.id },
        meta,
      );
      this.scope.resetCompanyCache();
      return { ...toDto(company, 1), super_admin: admin };
    } catch (e) {
      await this.db.$transaction(async (tx) => {
        await tx.auditLog.deleteMany({ where: { entityType: 'company', entityId: company.id } });
        await tx.company.delete({ where: { id: company.id } });
      });
      throw e;
    }
  }

  async update(id: string, dto: UpdateCompanyDto, actor: AuthUser, meta: RequestMeta) {
    this.assertOwner(actor);
    // plain UUID shape: the default company's fixed id is not a v4 UUID
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new AppException('VALIDATION_ERROR', 'id must be a UUID');
    const before = await this.db.company.findUnique({ where: { id } });
    if (!before) throw new AppException('NOT_FOUND', 'Company not found');
    if (id === DEFAULT_COMPANY_ID && dto.is_active === false) throw new AppException('CONFLICT', 'The default company cannot be deactivated');
    return this.db.$transaction(async (tx) => {
      const c = await tx.company.update({ where: { id }, data: { name: dto.name?.trim(), isActive: dto.is_active } });
      await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'UPDATE', entityType: 'company', entityId: id, before: toDto(before), after: toDto(c), meta }, tx);
      return toDto(c);
    });
  }

  private assertOwner(actor: AuthUser) {
    if (actor.role !== 'SUPER_ADMIN' || actor.companyId !== DEFAULT_COMPANY_ID) {
      throw new AppException('FORBIDDEN', 'Only Super Admins of the default company manage companies');
    }
  }
}

@ApiTags('companies')
@ApiBearerAuth()
@Controller('companies')
export class CompaniesController {
  constructor(private readonly svc: CompaniesService) {}

  @Roles(...WEB_ROLES_ALL, 'EMPLOYEE') @Get('current')
  async current(@CurrentUser() u: AuthUser) { return { data: await this.svc.current(u) }; }

  @Roles('SUPER_ADMIN') @Get()
  async list(@CurrentUser() u: AuthUser) { return { data: await this.svc.list(u) }; }

  @Roles('SUPER_ADMIN') @Post()
  async create(@Body() dto: CreateCompanyDto, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) { return { data: await this.svc.create(dto, u, m) }; }

  @Roles('SUPER_ADMIN') @Patch(':id')
  async update(@Param('id') id: string, @Body() dto: UpdateCompanyDto, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    return { data: await this.svc.update(id, dto, u, m) };
  }
}

/** [P3] ORG-01 multi-company. */
@Module({ imports: [UsersModule], controllers: [CompaniesController], providers: [CompaniesService] })
export class CompaniesModule {}
