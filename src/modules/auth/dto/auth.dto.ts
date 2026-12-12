import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsEmail,
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { Platform } from '../../../generated/prisma/enums';

// Request bodies use snake_case, exactly as in BRD section 7.

export class OtpSendDto {
  @ApiProperty({ example: '+919876543210' })
  @IsString()
  @MaxLength(20)
  phone: string;

  @ApiPropertyOptional({ description: 'Test builds only (SMS_PROVIDER=console): this phone\'s FCM token; the code is pushed to it. Ignored otherwise.' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  push_token?: string;
}

export class DeviceInfoDto {
  @ApiProperty({ description: 'Android ID, iOS identifierForVendor, or a browser-generated ID for WEB' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  device_uid: string;

  @ApiProperty({ enum: Platform, description: 'WEB = employee web portal in a browser' })
  @IsEnum(Platform)
  platform: Platform;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) model?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(30) os_version?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(20) app_version?: string;
  @ApiProperty() @IsBoolean() is_rooted: boolean;
  @ApiProperty() @IsBoolean() is_emulator: boolean;
}

export class OtpVerifyDto {
  @ApiProperty({ example: '+919876543210' })
  @IsString()
  @MaxLength(20)
  phone: string;

  @ApiProperty({ example: '482913' })
  @Matches(/^\d{6}$/, { message: 'otp must be 6 digits' })
  otp: string;

  @ApiProperty({ type: DeviceInfoDto })
  @ValidateNested()
  @Type(() => DeviceInfoDto)
  device: DeviceInfoDto;
}

export class WebLoginDto {
  @ApiProperty() @IsEmail() @MaxLength(150) email: string;
  @ApiProperty() @IsString() @IsNotEmpty() @MaxLength(128) password: string;
}

export class WebLoginOtpDto {
  @ApiProperty({ description: 'mfa_token from POST /auth/login' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  mfa_token: string;

  @ApiProperty({ example: '482913' })
  @Matches(/^\d{6}$/, { message: 'otp must be 6 digits' })
  otp: string;
}

export class RefreshDto {
  @ApiProperty() @IsString() @IsNotEmpty() @MaxLength(128) refresh_token: string;
}

export class LogoutDto {
  @ApiProperty() @IsString() @IsNotEmpty() @MaxLength(128) refresh_token: string;
}
