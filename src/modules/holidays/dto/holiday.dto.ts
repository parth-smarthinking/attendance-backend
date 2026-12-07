import { IsISO8601, IsBoolean, IsInt, IsOptional, IsString, IsUUID, Length, Matches, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { PageQueryDto } from '../../../common/dto/pagination.dto';
import { YMD } from '../../../common/dto/query';

export class CreateHolidayDto {
  @IsISO8601({ strict: true }) @Matches(YMD, { message: 'holiday_date must be YYYY-MM-DD' }) holiday_date!: string;
  @IsString() @Length(1, 100) name!: string;
  @IsOptional() @IsUUID() site_id?: string | null;
  @IsOptional() @IsBoolean() is_optional?: boolean;
}

export class UpdateHolidayDto {
  @IsOptional() @IsISO8601({ strict: true }) @Matches(YMD) holiday_date?: string;
  @IsOptional() @IsString() @Length(1, 100) name?: string;
  @IsOptional() @IsUUID() site_id?: string | null;
  @IsOptional() @IsBoolean() is_optional?: boolean;
}

export class ListHolidaysQuery extends PageQueryDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(2000) @Max(2100) year?: number;
  @IsOptional() @IsUUID() site_id?: string;
}
