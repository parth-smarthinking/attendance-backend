import { Body, Controller, Get, HttpCode, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { RateGroup } from '../../common/guards/user-throttler.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import type { AuthUser } from '../../common/types/auth-user';
import { requestMeta } from '../../common/utils/request';
import { AuthService } from './auth.service';
import {
  LogoutDto,
  OtpSendDto,
  OtpVerifyDto,
  RefreshDto,
  WebLoginDto,
  WebLoginOtpDto,
} from './dto/auth.dto';

/** BRD 7.2. Every response is `{ "data": ... }`. */
@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Public()
  @Get('mobile-config')
  async mobileConfig() {
    return { data: await this.auth.mobileConfig() };
  }

  /** BRD 7.1: OTP endpoints 5/min per IP */
  @Public()
  @RateGroup('otp')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('otp/send')
  @HttpCode(200)
  async sendOtp(@Body() dto: OtpSendDto) {
    return { data: await this.auth.sendOtp(dto.phone, dto.push_token) };
  }

  @Public()
  @RateGroup('otp')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('otp/verify')
  @HttpCode(200)
  async verifyOtp(@Body() dto: OtpVerifyDto, @Req() req: Request) {
    return { data: await this.auth.verifyOtp(dto, requestMeta(req)) };
  }

  @Public()
  @RateGroup('web-login')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('login')
  @HttpCode(200)
  async login(@Body() dto: WebLoginDto, @Req() req: Request) {
    return { data: await this.auth.webLogin(dto, requestMeta(req)) };
  }

  @Public()
  @RateGroup('otp')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('login/otp')
  @HttpCode(200)
  async loginOtp(@Body() dto: WebLoginOtpDto, @Req() req: Request) {
    return { data: await this.auth.webLoginOtp(dto, requestMeta(req)) };
  }

  @Public()
  @RateGroup('refresh')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('refresh')
  @HttpCode(200)
  async refresh(@Body() dto: RefreshDto, @Req() req: Request) {
    return { data: await this.auth.refresh(dto.refresh_token, requestMeta(req)) };
  }

  @ApiBearerAuth()
  @Post('logout')
  @HttpCode(204)
  async logout(@Body() dto: LogoutDto, @CurrentUser() user: AuthUser, @Req() req: Request) {
    await this.auth.logout(user.id, dto.refresh_token, requestMeta(req));
  }

  @ApiBearerAuth()
  @Post('consent')
  @HttpCode(200)
  async consent(@CurrentUser() user: AuthUser, @Req() req: Request) {
    return { data: await this.auth.acceptConsent(user, requestMeta(req)) };
  }

  @ApiBearerAuth()
  @Get('me')
  async me(@CurrentUser() user: AuthUser) {
    return { data: await this.auth.me(user.id, user.deviceId) };
  }
}
