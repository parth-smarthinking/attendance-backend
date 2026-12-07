import { ArrayMaxSize, ArrayUnique, IsArray, IsBoolean, IsInt, IsOptional, IsString, Length, Matches, Max, Min } from 'class-validator';
import { ToBoolean } from '../../../common/dto/query';
import { PageQueryDto } from '../../../common/dto/pagination.dto';

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export class CreateShiftDto {
  @IsString() @Length(1, 60) name!: string;
  @Matches(HHMM, { message: 'start_time must be HH:mm' }) start_time!: string;
  @Matches(HHMM, { message: 'end_time must be HH:mm' }) end_time!: string;
  @IsOptional() @IsInt() @Min(0) @Max(240) grace_min?: number;
  @IsOptional() @IsInt() @Min(1) @Max(1440) half_day_min?: number;
  @IsOptional() @IsInt() @Min(1) @Max(1440) full_day_min?: number;
  @IsOptional() @IsInt() @Min(0) @Max(720) early_checkin_min?: number | null;
  @IsOptional() @IsArray() @ArrayUnique() @ArrayMaxSize(7) @IsInt({ each: true }) @Min(0, { each: true }) @Max(6, { each: true })
  week_off_days?: number[];
}

export class UpdateShiftDto {
  @IsOptional() @IsString() @Length(1, 60) name?: string;
  @IsOptional() @Matches(HHMM) start_time?: string;
  @IsOptional() @Matches(HHMM) end_time?: string;
  @IsOptional() @IsInt() @Min(0) @Max(240) grace_min?: number;
  @IsOptional() @IsInt() @Min(1) @Max(1440) half_day_min?: number;
  @IsOptional() @IsInt() @Min(1) @Max(1440) full_day_min?: number;
  @IsOptional() @IsInt() @Min(0) @Max(720) early_checkin_min?: number | null;
  @IsOptional() @IsArray() @ArrayUnique() @ArrayMaxSize(7) @IsInt({ each: true }) @Min(0, { each: true }) @Max(6, { each: true })
  week_off_days?: number[];
  @IsOptional() @IsBoolean() is_active?: boolean;
}

export class ListShiftsQuery extends PageQueryDto {
  @IsOptional() @ToBoolean() @IsBoolean() is_active?: boolean;
}
