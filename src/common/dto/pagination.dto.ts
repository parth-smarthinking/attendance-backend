import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

/** BRD 7.1 list conventions: page (1), limit (20, max 100), sort (-field), search. */
export class PageQueryDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1)
  page: number = 1;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100)
  limit: number = 20;

  @IsOptional() @IsString() @MaxLength(40)
  sort?: string;

  @IsOptional() @IsString() @MaxLength(100)
  search?: string;
}

export interface Page<T> {
  data: T[];
  meta: { page: number; limit: number; total: number };
}

export function pageOf<T>(data: T[], total: number, q: { page: number; limit: number }): Page<T> {
  return { data, meta: { page: q.page, limit: q.limit, total } };
}

export const skipTake = (q: { page: number; limit: number }) => ({ skip: (q.page - 1) * q.limit, take: q.limit });

/**
 * "-created_at,name" -> [{createdAt:'desc'},{name:'asc'}], only for whitelisted
 * fields (snake_case in the API -> Prisma field). Unknown fields are ignored so
 * a client can never sort by an arbitrary column.
 */
export function parseSort(
  sort: string | undefined,
  allowed: Record<string, string>,
  fallback: Record<string, any>[],
): Record<string, any>[] {
  const out: Record<string, any>[] = [];
  for (const part of (sort ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const desc = part.startsWith('-');
    const field = allowed[desc ? part.slice(1) : part];
    if (field) out.push(nest(field, desc ? 'desc' : 'asc'));
  }
  return out.length ? out : fallback;
}

/** "user.employeeCode" + 'asc' -> { user: { employeeCode: 'asc' } } (Prisma relation ordering). */
function nest(path: string, dir: 'asc' | 'desc'): Record<string, any> {
  return path.split('.').reduceRight<any>((acc, key) => ({ [key]: acc }), dir);
}
