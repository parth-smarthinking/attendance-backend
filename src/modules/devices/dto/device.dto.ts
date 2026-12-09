import { IsEnum, IsOptional, IsString, IsUUID, Length } from 'class-validator';
import { PageQueryDto } from '../../../common/dto/pagination.dto';

export class ListDevicesQuery extends PageQueryDto {
  @IsOptional() @IsEnum(['PENDING', 'APPROVED', 'REJECTED', 'REVOKED']) status?: 'PENDING' | 'APPROVED' | 'REJECTED' | 'REVOKED';
  @IsOptional() @IsEnum(['ANDROID', 'IOS', 'WEB']) platform?: 'ANDROID' | 'IOS' | 'WEB';
  @IsOptional() @IsUUID() user_id?: string;
}

/** DEV-06: a remark is mandatory for approve, reject and revoke. */
export class DeviceDecisionDto {
  @IsString() @Length(1, 255, { message: 'remark is required (1-255 characters)' }) remark!: string;
}
