import { Type } from 'class-transformer';
import { IsBoolean, IsEnum, IsInt, IsNumber, IsOptional, IsString, IsUUID, Length, Matches, Max, Min } from 'class-validator';
import { HalfDayPart, RequestStatus } from '../../generated/prisma/client';
import { DateRangeQuery } from '../../common/dto/date-range.dto';
import { PageQueryDto } from '../../common/dto/pagination.dto';
import { ToBoolean, YMD } from '../../common/dto/query';
import { PartialType } from '@nestjs/swagger';

export class CreateLeaveType {
  @Matches(/^[A-Za-z0-9_-]{1,10}$/) code!: string;
  @IsString() @Length(1, 60) name!: string;
  @IsOptional() @IsBoolean() is_paid?: boolean;
  @IsNumber({ maxDecimalPlaces: 1 }) @Min(0) @Max(366) yearly_quota!: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 1 }) @Min(0) @Max(366) carry_forward_max?: number;
  @IsOptional() @IsBoolean() allow_half_day?: boolean;
  @IsOptional() @IsInt() @Min(0) @Max(366) requires_attachment_after_days?: number | null;
  @IsOptional() @IsBoolean() is_active?: boolean;
}
export class UpdateLeaveType extends PartialType(CreateLeaveType) {}
export class LeaveTypesQuery extends PageQueryDto {
  @IsOptional() @ToBoolean() @IsBoolean() is_active?: boolean;
}
export class LeaveBalanceQuery extends PageQueryDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(2000) @Max(2200) year?: number;
  @IsOptional() @IsUUID() user_id?: string;
  @IsOptional() @IsUUID() leave_type_id?: string;
}
export class ApplyLeave {
  @IsUUID() leave_type_id!: string;
  @Matches(YMD) from_date!: string;
  @Matches(YMD) to_date!: string;
  @IsOptional() @ToBoolean() @IsBoolean() is_half_day?: boolean;
  @IsOptional() @IsEnum(HalfDayPart) half_day_part?: HalfDayPart;
  @IsString() @Length(1, 2000) reason!: string;
}
export class LeaveQuery extends DateRangeQuery {
  @IsOptional() @IsEnum(RequestStatus) status?: RequestStatus;
  @IsOptional() @IsUUID() user_id?: string;
  @IsOptional() @IsUUID() leave_type_id?: string;
}
export class DecisionDto {
  @IsOptional() @IsString() @Length(1, 255) remark?: string;
}
export class AdjustLeave {
  @IsUUID() user_id!: string;
  @IsUUID() leave_type_id!: string;
  @IsInt() @Min(2000) @Max(2200) year!: number;
  @IsNumber({ maxDecimalPlaces: 1 }) @Min(-366) @Max(366) days!: number;
  @IsString() @Length(1, 255) reason!: string;
}
