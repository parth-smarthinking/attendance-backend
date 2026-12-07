import { IsISO8601, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { PageQueryDto } from '../../../common/dto/pagination.dto';

export class ListAuditLogsQuery extends PageQueryDto {
  @IsOptional() @IsISO8601({ strict: true }) from?: string;
  @IsOptional() @IsISO8601({ strict: true }) to?: string;
  @IsOptional() @IsUUID() actor_id?: string;
  @IsOptional() @IsString() @MaxLength(40) entity_type?: string;
  @IsOptional() @IsString() @MaxLength(64) entity_id?: string;
  @IsOptional() @IsString() @MaxLength(40) action?: string;
}
