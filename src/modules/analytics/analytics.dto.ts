import { IsISO8601, IsOptional, IsUUID, Matches } from 'class-validator';
import { YMD } from '../../common/dto/query';

export class AnalyticsQuery {
  @IsOptional() @IsISO8601({ strict: true }) @Matches(YMD, { message: 'from must be YYYY-MM-DD' }) from?: string;
  @IsOptional() @IsISO8601({ strict: true }) @Matches(YMD, { message: 'to must be YYYY-MM-DD' }) to?: string;
  @IsOptional() @IsUUID() department_id?: string;
  @IsOptional() @IsUUID() site_id?: string;
}
