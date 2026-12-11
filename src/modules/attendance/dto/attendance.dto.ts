import { Type } from 'class-transformer';
import { IsArray, IsBoolean, IsEnum, IsISO8601, IsOptional, IsString, IsUUID, Length, Matches } from 'class-validator';
import { DateRangeQuery } from '../../../common/dto/date-range.dto';
import { ToBoolean, ToList, YM, YMD } from '../../../common/dto/query';

const STATUSES = ['PRESENT', 'LATE', 'HALF_DAY', 'ABSENT', 'MISSED_CHECKOUT', 'WEEK_OFF', 'HOLIDAY', 'ON_LEAVE'] as const;
const REASONS = ['LOCATION_OFF', 'PERMISSION_DENIED', 'MOCK_LOCATION', 'STALE_LOCATION', 'LOW_ACCURACY', 'OUTSIDE_GEOFENCE', 'OUTSIDE_SHIFT_WINDOW', 'DEVICE_NOT_APPROVED', 'DEVICE_COMPROMISED', 'ALREADY_CHECKED_IN', 'NOT_CHECKED_IN', 'SELFIE_REQUIRED', 'SELFIE_INVALID', 'OFFLINE_TOO_OLD'] as const;

export class MonthQuery {
  @Matches(YM, { message: 'month must be YYYY-MM' }) month!: string;
}

export class DateParam {
  @IsISO8601({ strict: true }) @Matches(YMD, { message: 'date must be YYYY-MM-DD' }) date!: string;
}

export class HolidayRangeQuery {
  @IsISO8601({ strict: true }) @Matches(YMD, { message: 'from must be YYYY-MM-DD' }) from!: string;
  @IsISO8601({ strict: true }) @Matches(YMD, { message: 'to must be YYYY-MM-DD' }) to!: string;
}

export class PushTokenDto {
  /** an Expo push token, or a native Firebase (FCM) registration token when PUSH_PROVIDER=fcm */
  @IsString() @Length(10, 255) @Matches(/^(Expo(nent)?PushToken\[.+\]|[A-Za-z0-9_:-]{20,255})$/, { message: 'push_token must be an Expo push token or a Firebase registration token' }) push_token!: string;
}

export class ListAttendanceQuery extends DateRangeQuery {
  @IsOptional() @IsUUID() user_id?: string;
  @IsOptional() @IsUUID() site_id?: string;
  @IsOptional() @IsUUID() department_id?: string;
  @IsOptional() @ToList() @IsArray() @IsEnum(STATUSES, { each: true }) status?: (typeof STATUSES)[number][];
  @IsOptional() @ToBoolean() @IsBoolean() is_late?: boolean;
  @IsOptional() @ToBoolean() @IsBoolean() is_auto_checkout?: boolean;
  @IsOptional() @ToBoolean() @IsBoolean() is_manually_edited?: boolean;
}

/** BRD 7.6 PATCH /attendance/:id. The reason is mandatory (acceptance: manual edit without reason is refused). */
export class EditAttendanceDto {
  @IsOptional() @IsISO8601() check_in_at?: string;
  @IsOptional() @IsISO8601() check_out_at?: string;
  @IsOptional() @IsEnum(STATUSES) status?: (typeof STATUSES)[number];
  @IsString() @Length(3, 255, { message: 'reason is required (3-255 characters)' }) reason!: string;
}

export class ListPunchesQuery extends DateRangeQuery {
  @IsOptional() @IsUUID() user_id?: string;
  @IsOptional() @IsUUID() site_id?: string;
  @IsOptional() @IsEnum(['CHECK_IN', 'CHECK_OUT', 'BREAK_OUT', 'BREAK_IN']) type?: 'CHECK_IN' | 'CHECK_OUT' | 'BREAK_OUT' | 'BREAK_IN';
  @IsOptional() @IsEnum(['NONE', 'SUSPICIOUS', 'VERIFIED']) review_status?: 'NONE' | 'SUSPICIOUS' | 'VERIFIED';
  @IsOptional() @ToBoolean() @IsBoolean() time_mismatch?: boolean;
  /** [P3] W5 face filter */
  @IsOptional() @IsEnum(['MATCH', 'LOW_CONFIDENCE', 'MISMATCH', 'NOT_CHECKED']) face_result?: 'MATCH' | 'LOW_CONFIDENCE' | 'MISMATCH' | 'NOT_CHECKED';
}

export class ReviewPunchDto {
  @IsEnum(['SUSPICIOUS', 'VERIFIED']) review_status!: 'SUSPICIOUS' | 'VERIFIED';
  @IsOptional() @IsString() @Length(1, 255) remark?: string;
}

export class ListBlockedQuery extends DateRangeQuery {
  @IsOptional() @IsUUID() user_id?: string;
  @IsOptional() @ToList() @IsArray() @IsEnum(REASONS, { each: true }) reason?: (typeof REASONS)[number][];
  @IsOptional() @IsEnum(['SERVER', 'CLIENT']) source?: 'SERVER' | 'CLIENT';
}
