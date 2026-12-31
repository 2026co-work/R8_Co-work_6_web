import fs from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Remove volatile timestamp fields recursively so payload comparisons ignore
 * run-to-run clock differences.
 */
export function stripTimestamps(value, keys = ['updatedAt', 'fetchedAt']) {
  if (Array.isArray(value)) {
    return value.map(item => stripTimestamps(item, keys));
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (keys.includes(k)) continue;
    out[k] = stripTimestamps(v, keys);
  }
  return out;
}

/**
 * Write JSON only when meaningful content changed; otherwise keep existing timestamps
 * and skip rewriting the file so automated runs produce zero noisy diffs.
 */
export async function writeJsonIfChanged(filePath, newData, options = {}) {
  const keys = options.timestampKeys || ['updatedAt', 'fetchedAt'];
  let existing = null;
  if (existsSync(filePath)) {
    try {
      existing = JSON.parse(readFileSync(filePath, 'utf-8'));
    } catch {
      existing = null;
    }
  }

  if (existing !== null) {
    const prevNormalized = JSON.stringify(stripTimestamps(existing, keys));
    const nextNormalized = JSON.stringify(stripTimestamps(newData, keys));
    if (prevNormalized === nextNormalized) {
      return { changed: false, data: existing };
    }
  }

  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(newData, null, 2), 'utf-8');
  return { changed: true, data: newData };
}

/**
 * Determine active academic term ('前期' | '後期') and calendar term metadata
 * from calendar.json based on the current date.
 */
export function resolveActiveTermFromCalendar(calendarData, now = new Date()) {
  const fallback = {
    termKey: 'kouki',
    term: '後期',
    fiscalYear: calendarData?.meta?.fiscalYear || 2026,
    examStartDate: calendarData?.terms?.kouki?.examStartDate || '2027-02-02',
    examEndDate: calendarData?.terms?.kouki?.examEndDate || '2027-02-08'
  };
  if (!calendarData || !calendarData.terms) return fallback;

  const isoToday = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(now);
  const month = Number(isoToday.slice(5, 7));
  // April–September is 前期 (zenki), October–March is 後期 (kouki)
  const zenkiStart = calendarData.terms.zenki?.startDate;
  const koukiStart = calendarData.terms.kouki?.startDate;
  const koukiEnd = calendarData.terms.kouki?.springVacationEnd;
  const inFiscalWindow = (!zenkiStart || isoToday >= zenkiStart) && (!koukiEnd || isoToday <= koukiEnd);
  const isKouki = (koukiStart && inFiscalWindow) ? isoToday >= koukiStart : (month >= 10 || month <= 3);
  const termKey = isKouki ? 'kouki' : 'zenki';
  const termObj = calendarData.terms[termKey] || {};

  return {
    termKey,
    term: termObj.name || (isKouki ? '後期' : '前期'),
    fiscalYear: calendarData.meta?.fiscalYear || 2026,
    examStartDate: termObj.examStartDate || fallback.examStartDate,
    examEndDate: termObj.examEndDate || fallback.examEndDate
  };
}
