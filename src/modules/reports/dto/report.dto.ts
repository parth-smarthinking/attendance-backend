import { IsISO8601 } from 'class-validator';
import { Type } from 'class-transformer';
import { IsArray, IsEnum, IsInt, IsObject, IsOptional, IsUUID, Matches, Max, Min } from 'class-validator';
import { PageQueryDto } from '../../../common/dto/pagination.dto';
import { AlertStatus, AlertType, BlockReason, RequestStatus } from '../../../generated/prisma/client';
import { ToList, YM, YMD } from '../../../common/dto/query';
import { REPORT_TYPES, type ReportType } from '../report-types';

export class DailyReportQuery extends PageQueryDto {
  @IsOptional() @IsISO8601({ strict: true }) @Matches(YMD, { message: 'date must be YYYY-MM-DD' }) date?: string;
  @IsOptional() @IsUUID() site_id?: string;
  @IsOptional() @IsUUID() department_id?: string;
}

export class MusterReportQuery extends PageQueryDto {
  @Matches(YM, { message: 'month must be YYYY-MM' }) month!: string;
  @IsOptional() @IsUUID() site_id?: string;
  @IsOptional() @IsUUID() department_id?: string;
}

export class RangeReportQuery extends PageQueryDto {
  @IsISO8601({ strict: true }) @Matches(YMD, { message: 'from must be YYYY-MM-DD' }) from!: string;
  @IsISO8601({ strict: true }) @Matches(YMD, { message: 'to must be YYYY-MM-DD' }) to!: string;
  @IsOptional() @IsUUID() department_id?: string;
}

export class BlockedReportQuery extends RangeReportQuery {
  @IsOptional() @ToList() @IsArray() @IsEnum(BlockReason, { each: true }) reason?: BlockReason[];
}

export class PunchAuditReportQuery extends RangeReportQuery {
  @IsOptional() @IsUUID() user_id?: string;
}

export class PayrollReportQuery extends PageQueryDto {
  @Matches(YM, { message: 'month must be YYYY-MM' }) month!: string;
  @IsOptional() @IsUUID() department_id?: string;
}

export class WorkflowReportQuery extends RangeReportQuery {
  @IsOptional() @IsUUID() user_id?: string;
  @IsOptional() @IsUUID() site_id?: string;
  @IsOptional() @IsEnum(RequestStatus) status?: RequestStatus;
}

export class LeaveRegisterReportQuery extends WorkflowReportQuery {
  @IsOptional() @IsUUID() leave_type_id?: string;
}

export class LeaveBalanceReportQuery extends PageQueryDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(2000) @Max(2200) year?: number;
  @IsOptional() @IsUUID() user_id?: string;
  @IsOptional() @IsUUID() department_id?: string;
  @IsOptional() @IsUUID() leave_type_id?: string;
}

export class AlertsReportQuery extends RangeReportQuery {
  @IsOptional() @IsUUID() user_id?: string;
  @IsOptional() @IsUUID() site_id?: string;
  @IsOptional() @IsEnum(AlertStatus) alert_status?: AlertStatus;
  @IsOptional() @IsEnum(AlertType) alert_type?: AlertType;
}

export class ExportReportDto {
  @IsEnum(REPORT_TYPES) report_type!: ReportType;
  @IsEnum(['XLSX', 'PDF']) format!: 'XLSX' | 'PDF';
  @IsOptional() @IsObject() filters?: Record<string, unknown>;
}
