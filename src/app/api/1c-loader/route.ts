import { NextRequest, NextResponse } from 'next/server';
import { BSL_LOADER_BUILD_STAMP, generateBslLoader } from '@/lib/export1c';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

export async function GET(req: NextRequest) {
  const yearParam = req.nextUrl.searchParams.get('year');
  const parsedYear = yearParam ? Number.parseInt(yearParam, 10) : 2026;
  const reportingYear =
    Number.isFinite(parsedYear) && parsedYear >= 2000 && parsedYear <= 2100
      ? parsedYear
      : 2026;

  const bslCode = generateBslLoader({
    defaultReportingYear: reportingYear,
    defaultPackageFileName: 'Package_1C.json',
    defaultBase0FileName: 'base0_1c.json',
  });

  return new NextResponse(bslCode, {
    status: 200,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': 'attachment; filename="Loader_1C83.bsl"',
      'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0',
      Pragma: 'no-cache',
      Expires: '0',
      'X-Loader-Build-Stamp': BSL_LOADER_BUILD_STAMP,
    },
  });
}
