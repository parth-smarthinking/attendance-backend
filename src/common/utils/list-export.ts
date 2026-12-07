import { StreamableFile } from '@nestjs/common';
import { FORMAT_META, renderReport } from '../../modules/reports/report-renderer';
import type { Page, PageQueryDto } from '../dto/pagination.dto';

type Column = readonly [field: string, title: string];

export async function exportList(
  name: string,
  columns: readonly Column[],
  load: (page: Pick<PageQueryDto, 'page' | 'limit'>) => Promise<Page<object>>,
): Promise<StreamableFile> {
  const limit = 100;
  const rows: Record<string, string | number | null>[] = [];
  for (let page = 1; ; page++) {
    const result = await load({ page, limit });
    for (const row of result.data) {
      rows.push(Object.fromEntries(columns.map(([field]) => [field, cell(row, field)])));
    }
    if (!result.data.length || page * limit >= result.meta.total) break;
  }

  const bytes = await renderReport({
    title: name, columns: columns.map(([key, header]) => ({ key, header })), rows,
  }, 'XLSX');
  return new StreamableFile(bytes, {
    type: FORMAT_META.XLSX.mime,
    disposition: `attachment; filename="${name.toLowerCase().replaceAll(' ', '-')}.xlsx"`,
  });
}

function cell(row: object, field: string): string | number | null {
  let value: unknown = row;
  for (const key of field.split('.')) {
    if (!value || typeof value !== 'object') return null;
    value = (value as Record<string, unknown>)[key];
  }
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number' || typeof value === 'string') return value;
  return JSON.stringify(value);
}
