import { Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsEnum, IsInt, IsLatitude, IsLongitude, IsOptional, IsString, IsUUID, Length, Matches, Max, Min,
  ValidateIf, ValidateNested,
} from 'class-validator';
import { RequestStatus } from '../../generated/prisma/client';
import { DateRangeQuery } from '../../common/dto/date-range.dto';
import { YMD } from '../../common/dto/query';

export class TravelDestinationDto {
  /** An existing site. Leave out for any other place, which then needs name, lat and lng. */
  @IsOptional() @IsUUID() site_id?: string;
  @ValidateIf((d: TravelDestinationDto) => !d.site_id) @IsString() @Length(1, 120) name?: string;
  @IsOptional() @IsString() @Length(0, 255) address?: string;
  @ValidateIf((d: TravelDestinationDto) => !d.site_id) @IsLatitude() lat?: number;
  @ValidateIf((d: TravelDestinationDto) => !d.site_id) @IsLongitude() lng?: number;
  /** How close counts as "at this place" for check-in (other places only). Default 500 m. */
  @IsOptional() @IsInt() @Min(50) @Max(5000) radius_m?: number;
}

export class CreateTravelDto {
  @Matches(YMD, { message: 'start_date must be YYYY-MM-DD' }) start_date!: string;
  @Matches(YMD, { message: 'end_date must be YYYY-MM-DD' }) end_date!: string;
  @IsString() @Length(1, 500) purpose!: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(10) @ValidateNested({ each: true }) @Type(() => TravelDestinationDto) destinations!: TravelDestinationDto[];
}

export class TravelQuery extends DateRangeQuery {
  @IsOptional() @IsEnum(RequestStatus) status?: RequestStatus;
  @IsOptional() @IsUUID() user_id?: string;
}

export class TravelDecisionDto {
  @IsOptional() @IsString() @Length(1, 255) remark?: string;
}
