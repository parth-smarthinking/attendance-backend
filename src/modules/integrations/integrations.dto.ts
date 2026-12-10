import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsBoolean, IsIn, IsOptional, IsString, IsUrl, IsUUID, Length, Matches, MaxLength } from 'class-validator';
import type { IsURLOptions } from 'validator';
import { PageQueryDto } from '../../common/dto/pagination.dto';

/** INT-01: what an API key may do. */
export const API_SCOPES = ['payroll:read', 'hrms:write'] as const;
export type ApiScope = (typeof API_SCOPES)[number];

/** INT-02: events a webhook can subscribe to. */
export const WEBHOOK_EVENTS = ['punch.created', 'leave.approved', 'alert.created'] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

export class CreateApiClientDto {
  @IsString() @Length(1, 80) name!: string;
  @IsOptional() @ArrayMinSize(1) @ArrayUnique() @IsIn(API_SCOPES, { each: true }) scopes?: ApiScope[];
}

export class UpdateApiClientDto {
  @IsOptional() @IsString() @Length(1, 80) name?: string;
  @IsOptional() @IsBoolean() is_active?: boolean;
}

const URL_RULES: IsURLOptions = { protocols: ['http', 'https'], require_protocol: true, require_tld: false };

export class CreateWebhookDto {
  @IsUrl(URL_RULES) @MaxLength(500) url!: string;
  @ArrayMinSize(1) @ArrayMaxSize(WEBHOOK_EVENTS.length) @ArrayUnique() @IsIn(WEBHOOK_EVENTS, { each: true }) events!: WebhookEvent[];
}

export class UpdateWebhookDto {
  @IsOptional() @IsUrl(URL_RULES) @MaxLength(500) url?: string;
  @IsOptional() @ArrayMinSize(1) @ArrayMaxSize(WEBHOOK_EVENTS.length) @ArrayUnique() @IsIn(WEBHOOK_EVENTS, { each: true }) events?: WebhookEvent[];
  @IsOptional() @IsBoolean() is_active?: boolean;
  /** true = issue a new signing secret (returned once) */
  @IsOptional() @IsBoolean() rotate_secret?: boolean;
}

export class DeliveriesQuery extends PageQueryDto {
  @IsOptional() @IsIn(['PENDING', 'DELIVERED', 'FAILED']) status?: 'PENDING' | 'DELIVERED' | 'FAILED';
}

export class PayrollQuery {
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/, { message: 'month must be YYYY-MM' }) month!: string;
  @IsOptional() @IsIn(['json', 'csv']) format?: 'json' | 'csv';
  @IsOptional() @IsUUID() department_id?: string;
}
