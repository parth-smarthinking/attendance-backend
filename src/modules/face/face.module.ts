import { Body, Controller, Get, HttpCode, Module, Param, ParseUUIDPipe, Post, UploadedFiles, UseInterceptors } from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { IsOptional, IsString, Length } from 'class-validator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Meta } from '../../common/decorators/request-meta.decorator';
import { ADMIN_ROLES, Roles } from '../../common/decorators/roles.decorator';
import type { AuthUser } from '../../common/types/auth-user';
import type { RequestMeta } from '../../common/utils/request';
import { FaceClientService } from './face-client.service';
import { FaceVerifierService } from './face-verifier.service';
import { ENROL_PHOTOS, FaceService, MAX_PHOTO_BYTES } from './face.service';

class ResetFaceDto {
  @IsOptional() @IsString() @Length(1, 500) reason?: string;
}

/** BRD 10.3 face enrolment (FACE-01). Admin and Super Admin. */
@ApiTags('face')
@ApiBearerAuth()
@Controller('users/:id/face')
export class FaceController {
  constructor(private readonly svc: FaceService) {}

  /** Not in BRD 10.3: whether a person is enrolled (for the user detail and enrolment screens). */
  @Roles(...ADMIN_ROLES) @Get()
  async status(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser) {
    return { data: await this.svc.status(id, u) };
  }

  @Roles(...ADMIN_ROLES) @Post('enrol') @HttpCode(200) @ApiConsumes('multipart/form-data')
  @UseInterceptors(FilesInterceptor('photos', ENROL_PHOTOS + 1, { limits: { fileSize: MAX_PHOTO_BYTES, files: ENROL_PHOTOS + 1, fields: 0 } }))
  async enrol(@Param('id', ParseUUIDPipe) id: string, @UploadedFiles() files: Express.Multer.File[] | undefined,
    @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    return { data: await this.svc.enrol(id, files ?? [], u, m) };
  }

  @Roles(...ADMIN_ROLES) @Post('reset') @HttpCode(200)
  async reset(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ResetFaceDto, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    return { data: await this.svc.reset(id, dto.reason, u, m) };
  }
}

/** [P3] FACE-01..05: enrolment, and the punch-time check used by the attendance module. */
@Module({ controllers: [FaceController], providers: [FaceService, FaceClientService, FaceVerifierService], exports: [FaceVerifierService] })
export class FaceModule {}
