import { IsEnum, IsIn, IsOptional, IsString, IsUUID, Length } from 'class-validator';
import { IssueCategory, IssueStatus } from '../../generated/prisma/client';
import { PageQueryDto } from '../../common/dto/pagination.dto';

export class CreateIssueDto {
  @IsEnum(IssueCategory) category!: IssueCategory;
  @IsString() @Length(1, 2000) description!: string;
  @IsOptional() @IsIn(['ANDROID', 'IOS', 'WEB']) platform?: 'ANDROID' | 'IOS' | 'WEB';
  @IsOptional() @IsString() @Length(0, 120) device_model?: string;
  @IsOptional() @IsString() @Length(0, 40) os_version?: string;
  @IsOptional() @IsString() @Length(0, 40) app_version?: string;
}

export class IssueQuery extends PageQueryDto {
  @IsOptional() @IsEnum(IssueStatus) status?: IssueStatus;
  @IsOptional() @IsEnum(IssueCategory) category?: IssueCategory;
  @IsOptional() @IsUUID() user_id?: string;
}

export class IssueUpdateDto {
  @IsIn(['IN_PROGRESS', 'RESOLVED', 'OPEN']) status!: 'IN_PROGRESS' | 'RESOLVED' | 'OPEN';
  /** What was done; shown to the employee. Required to resolve. */
  @IsOptional() @IsString() @Length(1, 1000) remark?: string;
}
