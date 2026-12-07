import { Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsEnum, IsIn, IsInt, IsLatitude, IsLongitude, IsNumber, IsOptional, IsString,
  IsUUID, Length, Matches, Max, Min, ValidateIf, ValidateNested,
} from 'class-validator';
import { PageQueryDto } from '../../../common/dto/pagination.dto';

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export class LatLngDto {
  @Type(() => Number) @IsLatitude() lat!: number;
  @Type(() => Number) @IsLongitude() lng!: number;
}

class SiteFields {
  @IsOptional() @IsString() @Length(0, 500) address?: string | null;
  @IsOptional() @IsInt() @Min(1) @Max(1000) max_accuracy_m?: number | null;
  @IsOptional() @Matches(HHMM, { message: 'allowed_from must be HH:mm' }) allowed_from?: string | null;
  @IsOptional() @Matches(HHMM, { message: 'allowed_to must be HH:mm' }) allowed_to?: string | null;
  @IsOptional() @IsString() @Length(1, 40) timezone?: string;
  @IsOptional() @IsIn(['ACTIVE', 'INACTIVE']) status?: 'ACTIVE' | 'INACTIVE';
}

export class CreateSiteDto extends SiteFields {
  @IsString() @Matches(/^[A-Za-z0-9_-]{1,20}$/, { message: 'code must be 1-20 letters, digits, - or _' }) code!: string;
  @IsString() @Length(1, 120) name!: string;
  @IsEnum(['CIRCLE', 'POLYGON']) geofence_type!: 'CIRCLE' | 'POLYGON';

  @ValidateIf((o) => o.geofence_type === 'CIRCLE') @ValidateNested() @Type(() => LatLngDto) center?: LatLngDto;
  @IsOptional() @IsInt() @Min(20) @Max(2000) radius_m?: number;

  @ValidateIf((o) => o.geofence_type === 'POLYGON')
  @IsArray() @ArrayMinSize(3) @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => LatLngDto)
  polygon?: LatLngDto[];
}

export class UpdateSiteDto extends SiteFields {
  @IsOptional() @IsString() @Length(1, 120) name?: string;
  @IsOptional() @IsString() @Matches(/^[A-Za-z0-9_-]{1,20}$/) code?: string;
  @IsOptional() @IsEnum(['CIRCLE', 'POLYGON']) geofence_type?: 'CIRCLE' | 'POLYGON';
  @IsOptional() @ValidateNested() @Type(() => LatLngDto) center?: LatLngDto;
  @IsOptional() @IsInt() @Min(20) @Max(2000) radius_m?: number;
  @IsOptional() @IsArray() @ArrayMinSize(3) @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => LatLngDto) polygon?: LatLngDto[];
}

export class ListSitesQuery extends PageQueryDto {
  @IsOptional() @IsIn(['ACTIVE', 'INACTIVE']) status?: 'ACTIVE' | 'INACTIVE';
}

export class TestPointQuery {
  @Type(() => Number) @IsLatitude() lat!: number;
  @Type(() => Number) @IsLongitude() lng!: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) accuracy_m?: number;
}
