/**
 * scripts/build-data.mjs
 * 明石高専キャンパスポータル: マスターデータ取得・生成ランナー
 * 
 * すべてのスクレイパー・パーサーを隔離されたエラー境界（try/catch）で順次実行し、
 * ネットワーク不達やページ仕様変更時でも既存データまたはフォールバックを保護・維持します。
 * 
 * 実行方法:
 *   node scripts/build-data.mjs
 */

import fs from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { downloadFile } from './fetch-timetable-links.mjs';
import { resolveActiveTermFromCalendar, writeJsonIfChanged } from './lib/sync-utils.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DIST_DATA_DIR = path.join(PROJECT_ROOT, 'dist-data');
const FALLBACKS_DIR = path.join(PROJECT_ROOT, 'scripts', 'fallbacks');

const TASKS = [
  {
    id: 'timetable-links',
    name: '時間割PDFリンク取得 (timetable-links)',
    script: 'scripts/fetch-timetable-links.mjs',
    outputFile: 'timetable-links.json',
    fallbackFile: 'timetable-links.json'
  },
  {
    id: 'calendar',
    name: '年間行事予定取得 (calendar)',
    script: 'scripts/fetch-calendar.mjs',
    outputFile: 'calendar.json',
    fallbackFile: 'calendar.json'
  },
  {
    id: 'exam',
    name: '定期試験日程取得 (exam)',
    script: 'scripts/fetch-exam.mjs',
    outputFile: 'exam.json',
    fallbackFile: 'exam.json'
  },
  {
    id: 'cafeteria',
    name: '食堂メニュー取得 (cafeteria)',
    script: 'scripts/fetch-cafeteria.mjs',
    outputFile: 'cafeteria.json',
    fallbackFile: 'cafeteria.json'
  },
  {
    id: 'lessons',
    name: '時間割LESSONSデータ生成 (convert-to-lessons)',
    script: 'scripts/convert-to-lessons.mjs',
    outputFile: 'timetable-lessons.json',
    fallbackFile: 'timetable-lessons.json'
  }
];

function runChildScript(scriptRelativePath, args = []) {
  return new Promise((resolve) => {
    const fullPath = path.join(PROJECT_ROOT, scriptRelativePath);
    const child = spawn(process.execPath, [fullPath, ...args], {
      cwd: PROJECT_ROOT,
      stdio: 'inherit'
    });

    child.on('close', (code) => {
      resolve(code === 0);
    });

    child.on('error', (err) => {
      console.warn(`[WARN] プロセス実行エラー (${scriptRelativePath}):`, err.message);
      resolve(false);
    });
  });
}

function isValidTimetableLessonsFile(filePath) {
  if (!existsSync(filePath)) return false;
  try {
    const data = JSON.parse(readFileSync(filePath, 'utf-8'));
    return Boolean(data && typeof data === 'object' && Array.isArray(data.lessons));
  } catch {
    return false;
  }
}

function isValidLessonsFile(filePath) {
  if (!existsSync(filePath)) return false;
  try {
    const data = JSON.parse(readFileSync(filePath, 'utf-8'));
    return Array.isArray(data);
  } catch {
    return false;
  }
}

export async function resolveLessonsArgs(options = {}) {
  const projectRoot = options.projectRoot || PROJECT_ROOT;
  const distDataDir = options.distDataDir || DIST_DATA_DIR;
  const downloadFn = options.downloadFn || downloadFile;

  const linksPath = path.join(distDataDir, 'timetable-links.json');
  const calendarPath = path.join(distDataDir, 'calendar.json');
  const lessonsOutPath = path.join(distDataDir, 'timetable-lessons.json');
  const lessonsArrayPath = path.join(distDataDir, 'lessons.json');

  const hasValidExisting =
    isValidTimetableLessonsFile(lessonsOutPath) && isValidLessonsFile(lessonsArrayPath);

  if (!existsSync(linksPath)) {
    return hasValidExisting
      ? { mode: 'verify_existing', args: [] }
      : { mode: 'error', reason: 'timetable-links.json is missing' };
  }

  try {
    const linksData = JSON.parse(readFileSync(linksPath, 'utf-8'));
    let calendarData = null;
    if (existsSync(calendarPath)) {
      try {
        calendarData = JSON.parse(readFileSync(calendarPath, 'utf-8'));
      } catch {
        calendarData = null;
      }
    }
    const active = resolveActiveTermFromCalendar(calendarData);
    const lessonItems = linksData?.pages?.find(p => p.id === 'lesson')?.items || [];
    if (lessonItems.length === 0) {
      return hasValidExisting
        ? { mode: 'verify_existing', args: [] }
        : { mode: 'error', reason: 'No lesson items found in timetable-links.json' };
    }

    // Pick active term item first, otherwise newest updatedDate
    const matching = lessonItems.filter(i => i.term === active.term);
    const candidates = [...(matching.length > 0 ? matching : lessonItems)];
    candidates.sort((a, b) => String(b.updatedDate || '').localeCompare(String(a.updatedDate || '')));
    const targetLink = candidates[0];
    if (!targetLink?.url || !targetLink?.fileName) {
      return hasValidExisting
        ? { mode: 'verify_existing', args: [] }
        : { mode: 'error', reason: 'Target lesson PDF link is missing url or fileName' };
    }

    let currentMeta = null;
    if (isValidTimetableLessonsFile(lessonsOutPath)) {
      try {
        currentMeta = JSON.parse(readFileSync(lessonsOutPath, 'utf-8')).meta || null;
      } catch {
        currentMeta = null;
      }
    }

    const localSourcesPdf = path.join(projectRoot, 'sources', targetLink.fileName);
    const downloadedPdf = path.join(projectRoot, 'downloads', 'lesson', targetLink.fileName);
    const alreadySynced = Boolean(hasValidExisting && currentMeta?.sourceFile === targetLink.fileName);

    let pdfToParse = '';
    if (existsSync(localSourcesPdf)) {
      pdfToParse = localSourcesPdf;
    } else if (existsSync(downloadedPdf)) {
      pdfToParse = downloadedPdf;
    } else if (alreadySynced) {
      return { mode: 'verify_existing', args: [] };
    } else {
      try {
        await fs.mkdir(path.dirname(downloadedPdf), { recursive: true });
        console.log(` -> 新着時間割PDFをダウンロード中: ${targetLink.fileName}`);
        await downloadFn(targetLink.url, downloadedPdf);
        pdfToParse = downloadedPdf;
      } catch (dlErr) {
        console.warn(`[WARN] 時間割PDFダウンロード失敗 (${targetLink.fileName}): ${dlErr.message}`);
        if (hasValidExisting) {
          return { mode: 'verify_existing', args: [] };
        }
        return { mode: 'error', reason: `Failed to download ${targetLink.fileName}: ${dlErr.message}` };
      }
    }

    const args = [pdfToParse];
    if (targetLink.term) args.push(`--term=${targetLink.term}`);
    if (targetLink.fiscalYear) args.push(`--fiscal-year=${targetLink.fiscalYear}`);
    if (targetLink.url) args.push(`--source-url=${targetLink.url}`);
    return { mode: 'parse', args };
  } catch (err) {
    console.warn(`[WARN] 時間割PDFリンク解決エラー: ${err.message}`);
    if (hasValidExisting) {
      return { mode: 'verify_existing', args: [] };
    }
    return { mode: 'error', reason: err.message };
  }
}

export async function runBuildData() {
  console.log('====================================================');
  console.log('   明石高専キャンパスポータル マスターデータランナー');
  console.log(`   開始日時: ${new Date().toISOString()}`);
  console.log('====================================================\n');

  // dist-data ディレクトリの確実な自動作成
  await fs.mkdir(DIST_DATA_DIR, { recursive: true });

  const summary = [];

  for (const task of TASKS) {
    console.log(`\n▶ [${task.id}] ${task.name} 実行中...`);
    const outputPath = path.join(DIST_DATA_DIR, task.outputFile);
    const fallbackPath = path.join(FALLBACKS_DIR, task.fallbackFile);

    let scriptSuccess = false;
    let backupTimetable = null;
    let backupLessons = null;
    try {
      if (task.id === 'lessons') {
        const timetableLessonsPath = path.join(DIST_DATA_DIR, 'timetable-lessons.json');
        const lessonsPath = path.join(DIST_DATA_DIR, 'lessons.json');
        if (existsSync(timetableLessonsPath)) backupTimetable = readFileSync(timetableLessonsPath, 'utf-8');
        if (existsSync(lessonsPath)) backupLessons = readFileSync(lessonsPath, 'utf-8');

        const resolution = await resolveLessonsArgs();
        if (resolution.mode === 'parse') {
          scriptSuccess = await runChildScript(task.script, resolution.args);
          if (scriptSuccess) {
            const verified = await runChildScript('scripts/verify-lessons.mjs');
            if (!verified) {
              console.warn('[WARN] 時間割検証に失敗したため既存データへロールバックします');
              if (backupTimetable !== null) await fs.writeFile(timetableLessonsPath, backupTimetable, 'utf-8');
              if (backupLessons !== null) await fs.writeFile(lessonsPath, backupLessons, 'utf-8');
              scriptSuccess = false;
            }
          } else {
            if (backupTimetable !== null) await fs.writeFile(timetableLessonsPath, backupTimetable, 'utf-8');
            if (backupLessons !== null) await fs.writeFile(lessonsPath, backupLessons, 'utf-8');
          }
        } else if (resolution.mode === 'verify_existing') {
          console.log(' -> 既存の有効な時間割データを確認・検証します (PDF再解析スキップ)');
          const verified = await runChildScript('scripts/verify-lessons.mjs');
          if (verified) {
            scriptSuccess = true;
          } else {
            console.warn('[WARN] 既存時間割データの検証に失敗したためフォールバック/バックアップを確認します');
            let restored = false;
            if (backupTimetable !== null) {
              try {
                const parsedBackup = JSON.parse(backupTimetable);
                if (Array.isArray(parsedBackup?.lessons)) {
                  await fs.writeFile(timetableLessonsPath, backupTimetable, 'utf-8');
                  if (backupLessons !== null) {
                    JSON.parse(backupLessons);
                    await fs.writeFile(lessonsPath, backupLessons, 'utf-8');
                  }
                  restored = await runChildScript('scripts/verify-lessons.mjs');
                }
              } catch {
                restored = false;
              }
            }
            if (!restored && existsSync(fallbackPath)) {
              console.log(` -> フォールバックデータを復元します: ${task.fallbackFile}`);
              const fallbackContent = readFileSync(fallbackPath, 'utf-8');
              await fs.writeFile(outputPath, fallbackContent, 'utf-8');
            }
            scriptSuccess = false;
          }
        } else {
          console.warn(`[WARN] 時間割PDF解決不可のため解析をスキップします: ${resolution.reason || 'unknown error'}`);
          scriptSuccess = false;
        }
      } else {
        scriptSuccess = await runChildScript(task.script);
      }
    } catch (err) {
      console.warn(`[WARN] タスク実行例外 [${task.id}]:`, err.message);
      scriptSuccess = false;
    }

    // 成果物の存在確認とフォールバック適用
    let fileValid = false;
    if (existsSync(outputPath)) {
      try {
        const content = readFileSync(outputPath, 'utf-8');
        const parsed = JSON.parse(content);
        fileValid = task.id === 'lessons' ? Boolean(parsed && Array.isArray(parsed.lessons)) : true;
      } catch {
        console.warn(`[WARN] 出力ファイル破損検出: ${task.outputFile}`);
        fileValid = false;
      }
    }

    if (!fileValid) {
      if (existsSync(fallbackPath)) {
        console.log(` -> フォールバックデータを復元します: ${task.fallbackFile}`);
        const fallbackContent = readFileSync(fallbackPath, 'utf-8');
        await fs.writeFile(outputPath, fallbackContent, 'utf-8');
        fileValid = true;
      } else {
        console.error(`[ERROR] フォールバックデータも存在しません: ${task.fallbackFile}`);
      }
    }

    summary.push({
      id: task.id,
      name: task.name,
      scriptSuccess,
      fileValid,
      outputFile: task.outputFile
    });
  }

  // lessons.json と timetable-lessons.json の同期保証
  try {
    const timetableLessonsPath = path.join(DIST_DATA_DIR, 'timetable-lessons.json');
    const lessonsPath = path.join(DIST_DATA_DIR, 'lessons.json');
    if (existsSync(timetableLessonsPath)) {
      const data = JSON.parse(readFileSync(timetableLessonsPath, 'utf-8'));
      if (Array.isArray(data.lessons)) {
        await writeJsonIfChanged(lessonsPath, data.lessons);
      }
    }
  } catch (err) {
    console.warn('[WARN] lessons.json 同期中の軽微な警告:', err.message);
  }

  console.log('\n====================================================');
  console.log('              パイプライン実行サマリー');
  console.log('====================================================');
  let allHealthy = true;
  for (const s of summary) {
    const statusIcon = s.fileValid ? (s.scriptSuccess ? '✔ 成功 (最新)' : '▲ 成功 (フォールバック保持)') : '❌ 失敗 (ファイル無)';
    console.log(`  ${s.id.padEnd(18)}: ${statusIcon} -> dist-data/${s.outputFile}`);
    if (!s.fileValid) allHealthy = false;
  }
  console.log(`終了日時: ${new Date().toISOString()}`);
  console.log('====================================================\n');

  if (!allHealthy) {
    console.error('一部の必須データファイルが生成できませんでした。');
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  runBuildData().catch((err) => {
    console.error('致命的ランナーエラー:', err);
    process.exit(1);
  });
}
