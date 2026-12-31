import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateTimetable } from '../timetable-data.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_JSON_PATH = path.resolve(__dirname, '../dist-data/lessons.json');

export function verifyLessonsDataset(lessons) {
  const errors = [];
  if (!Array.isArray(lessons) || lessons.length < 300) {
    errors.push(`Expected >= 300 lessons, got ${Array.isArray(lessons) ? lessons.length : 0}`);
    return { ok: false, errors, checkedCount: 0 };
  }

  const advCount = lessons.filter(l => Number(l.grade) >= 6).length;
  if (advCount < 30) {
    errors.push(`Expected >= 30 advanced course lessons, got ${advCount}`);
  }

  const sampleSelections = [
    { grade: 1, department: 'M', classGroup: '1', studentType: 'regular', course: '', arts: 'music' },
    { grade: 1, department: 'E', classGroup: '2', studentType: 'regular', course: '', arts: 'art' },
    { grade: 2, department: 'C', classGroup: '3', studentType: 'regular', course: '', arts: 'music' },
    { grade: 3, department: 'A', classGroup: '1', studentType: 'regular', course: '', arts: 'music' },
    { grade: 4, department: 'E', classGroup: '1', studentType: 'regular', course: 'EJ', arts: 'music' },
    { grade: 4, department: 'E', classGroup: '1', studentType: 'regular', course: 'ED', arts: 'music' },
    { grade: 5, department: 'M', classGroup: '1', studentType: 'regular', course: '', arts: 'music' },
    { grade: 6, department: 'ME', classGroup: '1', studentType: 'regular', course: '', arts: 'music' },
    { grade: 6, department: 'AC', classGroup: '1', studentType: 'regular', course: '', arts: 'music' },
    { grade: 7, department: 'ME', classGroup: '1', studentType: 'regular', course: '', arts: 'music' },
    { grade: 7, department: 'AC', classGroup: '1', studentType: 'regular', course: '', arts: 'music' }
  ];

  for (const sel of sampleSelections) {
    try {
      const res = generateTimetable(lessons, sel);
      if (!res.selected || res.selected.length === 0) {
        errors.push(`Empty schedule for grade=${sel.grade} dept=${sel.department} course=${sel.course}`);
      }
      if (res.conflicts > 0) {
        errors.push(`Detected ${res.conflicts} conflicts for grade=${sel.grade} dept=${sel.department}`);
      }
    } catch (err) {
      errors.push(`generateTimetable failed for grade=${sel.grade} dept=${sel.department}: ${err.message}`);
    }
  }

  return { ok: errors.length === 0, errors, checkedCount: sampleSelections.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const targetPath = process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_JSON_PATH;
  const lessons = JSON.parse(fs.readFileSync(targetPath, 'utf8'));
  const check = verifyLessonsDataset(lessons);

  console.log('=== 生成された lessons.json と既存UI描画エンジンの結合テスト ===');
  const result = generateTimetable(lessons, {
    grade: 1,
    department: 'M',
    classGroup: '1',
    studentType: 'regular',
    course: '',
    arts: 'music'
  });
  console.log(`選択条件: 1年 M学科 1組 音楽選択`);
  console.log(`該当授業数: ${result.selected.length} コマ / 全授業: ${lessons.length} 件`);
  console.log(`代表パターン検証 (${check.checkedCount}件): ${check.ok ? 'PASS' : 'FAIL'}`);

  if (!check.ok) {
    for (const e of check.errors) console.error(' - ERROR:', e);
    process.exit(1);
  }
}
