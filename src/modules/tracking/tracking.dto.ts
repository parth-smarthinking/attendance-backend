import { Type } from 'class-transformer';
import { YMD } from '../../common/dto/query';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsDefined, IsInt, IsISO8601, IsLatitude, IsLongitude, IsNumber, IsOptional, IsUUID, Matches, Max, Min, ValidateIf, ValidateNested } from 'class-validator';

class PingDto {
  @ValidateIf((ping: PingDto) => ping.location_enabled) @IsDefined() @IsLatitude() lat?: number;
  @ValidateIf((ping: PingDto) => ping.location_enabled) @IsDefined() @IsLongitude() lng?: number;
  @ValidateIf((ping: PingDto) => ping.location_enabled) @IsDefined() @IsNumber() @Min(0) @Max(99999.99) accuracy_m?: number;
  @IsBoolean() is_mocked!: boolean;
  @IsBoolean() location_enabled!: boolean;
  @IsOptional() @IsInt() @Min(0) @Max(100) battery_pct?: number;
  @IsISO8601({ strict: true, strictSeparator: true }) @Matches(/T.*(?:Z|[+-]\d{2}:\d{2})$/) captured_at!: string;
}
export class PingsDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => PingDto) pings!: PingDto[];
}
export class LiveMapQuery {
  @IsOptional() @IsUUID() site_id?: string;
  @IsOptional() @IsUUID() department_id?: string;
}
export class RouteQuery {
  @IsUUID() user_id!: string;
  @IsOptional() @Matches(YMD, { message: 'date must be YYYY-MM-DD' }) date?: string;
}
