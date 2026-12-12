import { IsISO8601 } from 'class-validator';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayUnique, IsArray, IsBoolean, IsEmail, IsEnum, IsInt, IsOptional, IsString, IsUUID, Length, Matches, Max, Min,
} from 'class-validator';
import { PageQueryDto } from '../../../common/dto/pagination.dto';
import { ToBoolean, YMD } from '../../../common/dto/query';

/** The Manager role is retired: Super Admin > Admin > Employee. */
const ROLES = ['SUPER_ADMIN', 'ADMIN', 'EMPLOYEE'] as const;
type Role = (typeof ROLES)[number];

export class CreateUserDto {
  @IsString() @Matches(/^[A-Za-z0-9_-]{1,30}$/, { message: 'employee_code must be 1-30 letters, digits, - or _' }) employee_code!: string;
  @IsString() @Length(1, 120) full_name!: string;
  @IsString() @Length(8, 20) phone!: string;
  @IsOptional() @IsEmail() @Length(1, 150) email?: string | null;
  @IsOptional() @IsEnum(ROLES) role?: Role;
  @IsOptional() @IsUUID() department_id?: string | null;
  /** The admin this person works under. An Admin's new employees are always placed under that Admin. */
  @IsOptional() @IsUUID() manager_id?: string | null;
  /** One of their admin's groups. */
  @IsOptional() @IsUUID() group_id?: string | null;
  @IsOptional() @IsString() @Length(1, 80) designation?: string | null;
  @IsOptional() @IsISO8601({ strict: true }) @Matches(YMD, { message: 'date_of_joining must be YYYY-MM-DD' }) date_of_joining?: string | null;
  @IsOptional() @IsBoolean() is_attendance_tracked?: boolean;

  @IsOptional() @IsArray() @ArrayUnique() @ArrayMaxSize(50) @IsUUID('all', { each: true }) site_ids?: string[];
  @IsOptional() @IsUUID() primary_site_id?: string;
  @IsOptional() @IsUUID() shift_id?: string;
  @IsOptional() @IsISO8601({ strict: true }) @Matches(YMD) shift_effective_from?: string;
  @IsOptional() @IsArray() @ArrayUnique() @IsInt({ each: true }) @Min(0, { each: true }) @Max(6, { each: true }) week_off_override?: number[];

  /** Not in the BRD body: web roles need a way to get a password. Strength is checked in the service. */
  @IsOptional() @IsString() @Length(10, 72) password?: string;
  @IsOptional() @IsBoolean() mfa_enabled?: boolean;
}

export class UpdateUserDto {
  @IsOptional() @IsString() @Length(1, 120) full_name?: string;
  @IsOptional() @IsString() @Length(8, 20) phone?: string;
  @IsOptional() @IsEmail() @Length(1, 150) email?: string | null;
  @IsOptional() @IsString() @Matches(/^[A-Za-z0-9_-]{1,30}$/) employee_code?: string;
  @IsOptional() @IsEnum(ROLES) role?: Role;
  @IsOptional() @IsUUID() department_id?: string | null;
  /** The admin this person works under. An Admin's new employees are always placed under that Admin. */
  @IsOptional() @IsUUID() manager_id?: string | null;
  /** One of their admin's groups. */
  @IsOptional() @IsUUID() group_id?: string | null;
  @IsOptional() @IsString() @Length(1, 80) designation?: string | null;
  @IsOptional() @IsISO8601({ strict: true }) @Matches(YMD) date_of_joining?: string | null;
  @IsOptional() @IsBoolean() is_attendance_tracked?: boolean;
  @IsOptional() @IsString() @Length(10, 72) password?: string;
  @IsOptional() @IsBoolean() mfa_enabled?: boolean;
}

export class ReplaceSitesDto {
  @IsArray() @ArrayUnique() @ArrayMaxSize(50) @IsUUID('all', { each: true }) site_ids!: string[];
  @IsOptional() @IsUUID() primary_site_id?: string;
}

export class AssignShiftDto {
  @IsUUID() shift_id!: string;
  @IsISO8601({ strict: true }) @Matches(YMD, { message: 'effective_from must be YYYY-MM-DD' }) effective_from!: string;
  @IsOptional() @IsArray() @ArrayUnique() @IsInt({ each: true }) @Min(0, { each: true }) @Max(6, { each: true }) week_off_override?: number[] | null;
}

export class ListUsersQuery extends PageQueryDto {
  @IsOptional() @IsEnum(['ACTIVE', 'INACTIVE']) status?: 'ACTIVE' | 'INACTIVE';
  @IsOptional() @IsEnum(ROLES) role?: Role;
  @IsOptional() @IsUUID() department_id?: string;
  @IsOptional() @IsUUID() site_id?: string;
  @IsOptional() @IsUUID() manager_id?: string;
  @IsOptional() @IsUUID() group_id?: string;
  @IsOptional() @ToBoolean() @IsBoolean() is_attendance_tracked?: boolean;
}
