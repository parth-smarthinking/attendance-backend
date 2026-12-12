import { ArrayMaxSize, ArrayUnique, IsArray, IsOptional, IsString, IsUUID, Length } from 'class-validator';
import { PageQueryDto } from '../../common/dto/pagination.dto';

export class CreateGroupDto {
  @IsString() @Length(1, 80) name!: string;
  @IsOptional() @IsString() @Length(0, 255) description?: string | null;
  /** Super Admin only: the admin who owns the group. An Admin's groups are always their own. */
  @IsOptional() @IsUUID() owner_id?: string;
}

export class UpdateGroupDto {
  @IsOptional() @IsString() @Length(1, 80) name?: string;
  @IsOptional() @IsString() @Length(0, 255) description?: string | null;
}

export class SetMembersDto {
  @IsArray() @ArrayUnique() @ArrayMaxSize(1000) @IsUUID('all', { each: true }) user_ids!: string[];
}

export class ListGroupsQuery extends PageQueryDto {
  @IsOptional() @IsUUID() owner_id?: string;
}
