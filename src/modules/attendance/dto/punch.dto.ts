import { Type } from 'class-transformer';
import { IsBoolean, IsEnum, IsISO8601, IsInt, IsLatitude, IsLongitude, IsNumber, IsObject, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min } from 'class-validator';
import { ToBoolean } from '../../../common/dto/query';

/** BRD 7.3 POST /attendance/check-in | check-out (multipart/form-data; the selfie is the `selfie` file). */
export class PunchDto {
  @IsUUID() idempotency_key!: string;
  @Type(() => Number) @IsLatitude() latitude!: number;
  @Type(() => Number) @IsLongitude() longitude!: number;
  @Type(() => Number) @IsNumber() @Min(0) @Max(99999.99) accuracy_m!: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(-999999.99) @Max(999999.99) altitude_m?: number;
  @IsISO8601({ strict: true, strictSeparator: true }) location_time!: string;
  @IsISO8601({ strict: true, strictSeparator: true }) device_time!: string;
  @ToBoolean() @IsBoolean() is_mocked!: boolean;
  @IsOptional() @IsString() @MaxLength(30) provider?: string;
  @ToBoolean() @IsBoolean() is_rooted!: boolean;
  /** Phone battery (0-100). Shown to admins only. */
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(100) battery_pct?: number;
}

/** POST /attendance/client-events: failures the app detects before a GPS fix exists. */
export class ClientEventDto {
  @IsEnum(['LOCATION_OFF', 'PERMISSION_DENIED', 'MOCK_LOCATION', 'DEVICE_COMPROMISED']) event!: 'LOCATION_OFF' | 'PERMISSION_DENIED' | 'MOCK_LOCATION' | 'DEVICE_COMPROMISED';
  @IsEnum(['CHECK_IN', 'CHECK_OUT']) attempt_type!: 'CHECK_IN' | 'CHECK_OUT';
  @IsOptional() @IsISO8601({ strict: true, strictSeparator: true }) device_time?: string;
  @IsOptional() @Type(() => Number) @IsLatitude() latitude?: number;
  @IsOptional() @Type(() => Number) @IsLongitude() longitude?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) @Max(99999.99) accuracy_m?: number;
  @IsOptional() @IsObject() details?: Record<string, unknown>;
}

export class OfflinePunchDto extends PunchDto {
  @Matches(/T.*(?:Z|[+-]\d{2}:\d{2})$/) declare location_time: string;
  @Matches(/T.*(?:Z|[+-]\d{2}:\d{2})$/) declare device_time: string;
  @IsEnum({ CHECK_IN: 'CHECK_IN', CHECK_OUT: 'CHECK_OUT' }) punch_type!: 'CHECK_IN' | 'CHECK_OUT';
}
