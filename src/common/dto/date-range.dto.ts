import { IsISO8601, IsOptional, Matches } from 'class-validator';
import { PageQueryDto } from './pagination.dto';
import { YMD } from './query';

/** from / to are business dates (YYYY-MM-DD), both inclusive. */
export class DateRangeQuery extends PageQueryDto {
  @IsOptional() @IsISO8601({ strict: true }) @Matches(YMD, { message: 'from must be YYYY-MM-DD' }) from?: string;
  @IsOptional() @IsISO8601({ strict: true }) @Matches(YMD, { message: 'to must be YYYY-MM-DD' }) to?: string;
}
