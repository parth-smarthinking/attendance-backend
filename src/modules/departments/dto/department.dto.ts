import { IsBoolean, IsOptional, IsString, Length, Matches } from 'class-validator';
import { Type } from 'class-transformer';
import { ToBoolean } from '../../../common/dto/query';
import { PageQueryDto } from '../../../common/dto/pagination.dto';

export class CreateDepartmentDto {
  @IsString() @Length(1, 100) name!: string;
  @IsString() @Matches(/^[A-Za-z0-9_-]{1,20}$/, { message: 'code must be 1-20 letters, digits, - or _' }) code!: string;
}

export class UpdateDepartmentDto {
  @IsOptional() @IsString() @Length(1, 100) name?: string;
  @IsOptional() @IsString() @Matches(/^[A-Za-z0-9_-]{1,20}$/) code?: string;
  @IsOptional() @IsBoolean() is_active?: boolean;
}

export class ListDepartmentsQuery extends PageQueryDto {
  @IsOptional() @ToBoolean() @IsBoolean() is_active?: boolean;
}
