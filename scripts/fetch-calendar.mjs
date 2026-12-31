/**
 * scripts/fetch-calendar.mjs
 * 明石高専の年間行事予定（年間カレンダー）を取得・解析するスクリプト
 * 
 * 実行方法:
 *   node scripts/fetch-calendar.mjs
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeJsonIfChanged } from './lib/sync-utils.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const OUTPUT_PATH = path.join(PROJECT_ROOT, 'dist-data', 'calendar.json');
const FALLBACK_PATH = path.join(PROJECT_ROOT, 'scripts', 'fallbacks', 'calendar.json');

const CALENDAR_URL = 'https://www.akashi.ac.jp/life/calendar.html';

export async function fetchPage(url, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
      }
    });

    if (!response.ok) {
      throw new Error(`HTTPエラー (${response.status} ${response.statusText}): ${url}`);
    }

    const buffer = await response.arrayBuffer();
    let text = new TextDecoder('utf-8').decode(buffer);
    if (text.includes('charset=Shift_JIS') || text.includes('charset=shift_jis')) {
      text = new TextDecoder('shift-jis').decode(buffer);
    }
    return text;
  } finally {
    clearTimeout(timer);
  }
}

export function extractCalendarPdfLinks(html, baseUrl) {
  const links = {
    zenkiPdfUrl: '',
    koukiPdfUrl: ''
  };

  const anchorRegex = /<a\b[^>]*\bhref=["']([^"']+\.pdf(?:\?[^"']*)?)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = anchorRegex.exec(html)) !== null) {
    const rawHref = match[1].trim();
    const rawText = match[2].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    try {
      const absoluteUrl = new URL(rawHref, baseUrl).href;
      const lowerHref = rawHref.toLowerCase();
      if (rawText.includes('前期') || lowerHref.includes('zenki')) {
        links.zenkiPdfUrl = absoluteUrl;
      } else if (rawText.includes('後期') || lowerHref.includes('kouki')) {
        links.koukiPdfUrl = absoluteUrl;
      }
    } catch {
      // ignore invalid URL
    }
  }

  return links;
}

export function extractCalendarEventsFromHtml(html, baselineEvents = []) {
  const merged = Array.isArray(baselineEvents) ? [...baselineEvents] : [];
  if (!html || typeof html !== 'string') return merged;
  const seen = new Set(merged.map(e => `${e.date}|${e.title || e.name || ''}`));
  const rowRegex = /<(?:tr|li|p)\b[^>]*>([\s\S]*?)<\/(?:tr|li|p)>/gi;
  let match;
  while ((match = rowRegex.exec(html)) !== null) {
    const plain = match[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const dm = plain.match(/(\d{4})[\/\-年](\d{1,2})[\/\-月](\d{1,2})/);
    if (!dm) continue;
    const dateStr = `${dm[1]}-${String(Number(dm[2])).padStart(2, '0')}-${String(Number(dm[3])).padStart(2, '0')}`;
    const title = plain.slice(dm.index + dm[0].length).replace(/^[日\s：:\-–]+/, '').trim();
    if (!title || title.length > 60) continue;
    const key = `${dateStr}|${title}`;
    if (!seen.has(key)) {
      seen.add(key);
      const isHoliday = /祝日|休業|休校|の日$/.test(title);
      const isExam = /試験/.test(title);
      const isNoClassEvent = /【授業なし】|授業なし|予備日|研修|旅行|セミナー|スポーツ大会|高専祭準備|答案返却|報告会|終業式|卒業式/.test(title);
      merged.push({
        date: dateStr,
        title,
        hasClasses: !isHoliday && !isExam && !isNoClassEvent,
        type: isExam ? 'exam' : (isHoliday ? 'holiday' : 'event')
      });
    }
  }
  return merged.sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')));
}

export async function fetchPdfBuffer(url, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
      }
    });
    if (!response.ok) {
      throw new Error(`PDF HTTPエラー (${response.status} ${response.statusText}): ${url}`);
    }
    return Buffer.from(await response.arrayBuffer());
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 明石高専 年間行事予定PDF（前期/後期）の「回数」欄を pdf2json で解析し、
 * 日付ごとの公式授業回数マップ（officialWeeks）を返す。
 */
export async function parseCalendarPdfBuffer(buffer, fiscalYear = 2026) {
  const { default: PDFParser } = await import('pdf2json');
  const data = await new Promise((resolve, reject) => {
    const parser = new PDFParser();
    parser.on('pdfParser_dataError', err => reject(err?.parserError || err));
    parser.on('pdfParser_dataReady', resolve);
    parser.parseBuffer(buffer);
  });

  const norm = s => String(s || '').replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).trim();
  const officialWeeks = {};
  const pages = Array.isArray(data?.Pages) ? data.Pages : [];

  for (const page of pages) {
    const items = (page.Texts || []).map(t => ({
      x: Number(t.x),
      y: Number(t.y),
      txt: (t.R || []).map(r => {
        try { return decodeURIComponent(r.T || ''); } catch { return r.T || ''; }
      }).join('')
    }));

    const countXs = items
      .filter(i => norm(i.txt) === '回' && i.y < 6.5)
      .map(i => i.x)
      .sort((a, b) => a - b);

    const monthHeaders = items
      .filter(i => i.y < 6.5 && /(?:1[0-2]|[1-9])月$/.test(norm(i.txt).replace(/\s+/g, '')))
      .map(i => {
        const mMatch = norm(i.txt).replace(/\s+/g, '').match(/(\d{1,2})月$/);
        return mMatch ? { x: i.x, m: Number(mMatch[1]) } : null;
      })
      .filter(Boolean)
      .sort((a, b) => a.x - b.x);

    const colCount = Math.min(monthHeaders.length, countXs.length);
    for (let idx = 0; idx < colCount; idx++) {
      const mh = monthHeaders[idx];
      const minX = idx === 0 ? 0 : countXs[idx - 1] + 0.45;
      const countX = countXs[idx];
      const maxX = countX + 0.55;
      const year = mh.m >= 4 ? fiscalYear : fiscalYear + 1;
      const mStr = String(mh.m).padStart(2, '0');
      const colItems = items.filter(i => i.y >= 5.0 && i.x >= minX && i.x <= maxX);
      const dowItems = colItems
        .filter(i => /^[月火水木金土日]$/.test(norm(i.txt)) && i.x < minX + 3.2)
        .sort((a, b) => a.y - b.y);

      for (const dowIt of dowItems) {
        const dayNumItems = colItems
          .filter(i => Math.abs(i.y - dowIt.y) < 0.35 && i.x < dowIt.x && /^\d{1,2}$/.test(norm(i.txt)))
          .sort((a, b) => a.x - b.x);
        const dayNum = Number(dayNumItems.map(i => norm(i.txt)).join(''));
        if (!dayNum || dayNum > 31) continue;

        const ds = `${year}-${mStr}-${String(dayNum).padStart(2, '0')}`;
        const rowTexts = colItems
          .filter(i => Math.abs(i.y - dowIt.y) < 0.55 && i.x > dowIt.x + 0.2 && i.x < countX - 0.35)
          .map(i => norm(i.txt))
          .join(' ');
        const countIt = colItems.find(i =>
          Math.abs(i.y - dowIt.y) < 0.55
          && i.x >= countX - 0.35
          && i.x <= countX + 0.55
          && /^\d{1,2}$/.test(norm(i.txt))
        );
        if (countIt) {
          const subM = rowTexts.match(/[＜<]([月火水木金])曜日授業[＞>]/);
          officialWeeks[ds] = {
            dayLabel: subM ? subM[1] : norm(dowIt.txt),
            weekNum: Number(norm(countIt.txt)),
            ...(subM ? { isSubstituted: true } : {})
          };
        }
      }
    }
  }

  return officialWeeks;
}

export async function loadBaselineCalendar() {
  try {
    const raw = await fs.readFile(FALLBACK_PATH, 'utf-8');
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Baseline calendar fallback missing at ${FALLBACK_PATH}: ${err.message}`);
  }
}

export async function runFetchCalendar() {
  console.log('=== 明石高専 年間行事予定表 取得スクリプト ===');
  console.log(`URL: ${CALENDAR_URL}`);

  let previousData = null;
  try {
    const raw = await fs.readFile(OUTPUT_PATH, 'utf-8');
    previousData = JSON.parse(raw);
  } catch {
    // No previous file, will load baseline
  }

  const baseline = await loadBaselineCalendar();
  let result = null;

  try {
    const html = await fetchPage(CALENDAR_URL);
    console.log(` -> ページ取得成功 (${html.length} bytes)`);

    const pdfLinks = extractCalendarPdfLinks(html, CALENDAR_URL);
    console.log(' -> 検出されたPDFリンク:', pdfLinks);
    const events = extractCalendarEventsFromHtml(html, baseline.events);

    const fiscalYear = baseline.meta.fiscalYear || 2026;
    const zenkiPdfUrl = pdfLinks.zenkiPdfUrl || baseline.meta.zenkiPdfUrl || '';
    const koukiPdfUrl = pdfLinks.koukiPdfUrl || baseline.meta.koukiPdfUrl || '';
    const officialWeeks = { ...(baseline.officialWeeks || {}) };
    for (const pdfUrl of [zenkiPdfUrl, koukiPdfUrl].filter(Boolean)) {
      try {
        const pdfBuf = await fetchPdfBuffer(pdfUrl);
        const parsedWeeks = await parseCalendarPdfBuffer(pdfBuf, fiscalYear);
        Object.assign(officialWeeks, parsedWeeks);
        console.log(` -> PDF回数欄を抽出: ${Object.keys(parsedWeeks).length}件 (${pdfUrl})`);
      } catch (pdfErr) {
        console.warn(`[WARN] PDF回数欄の取得をスキップ (${pdfUrl}): ${pdfErr.message}`);
      }
    }

    result = {
      meta: {
        title: baseline.meta.title,
        fiscalYear,
        sourceUrl: CALENDAR_URL,
        zenkiPdfUrl,
        koukiPdfUrl,
        updatedAt: new Date().toISOString()
      },
      terms: baseline.terms,
      daySubstitutions: baseline.daySubstitutions,
      officialWeeks,
      events
    };
  } catch (err) {
    console.warn(`[WARN] カレンダー取得失敗: ${err.message}`);
    if (previousData && previousData.meta && previousData.terms) {
      console.log(' -> 既存の有効な calendar.json を保持・再利用します');
      result = previousData;
    } else {
      console.log(' -> ベースラインフォールバックを使用します');
      result = baseline;
    }
  }

  const { changed, data: finalData } = await writeJsonIfChanged(OUTPUT_PATH, result);
  console.log(changed ? `✔ calendar.json 保存完了: ${OUTPUT_PATH}` : `✔ calendar.json 変更なし (タイムスタンプ保持): ${OUTPUT_PATH}`);
  return finalData;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runFetchCalendar().catch(err => {
    console.error('致命的エラー:', err);
    process.exit(1);
  });
}
