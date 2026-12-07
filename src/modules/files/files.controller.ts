import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsString, MaxLength, MinLength } from 'class-validator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import type { AuthUser } from '../../common/types/auth-user';
import { FilesService } from './files.service';

class SignedUrlQuery {
  @IsString() @MinLength(3) @MaxLength(255) key!: string;
}

/** BRD 7.6 GET /files/signed-url?key=  (Admin, Manager for their team, the owner). */
@ApiTags('files')
@ApiBearerAuth()
@Controller('files')
export class FilesController {
  constructor(private readonly files: FilesService) {}

  @Get('signed-url')
  async signedUrl(@Query() q: SignedUrlQuery, @CurrentUser() u: AuthUser) {
    return { data: await this.files.signedUrl(u, q.key) };
  }
}
