// Round 24 (2026-12-12): opening hours as text an owner types in a spreadsheet, and back.
//
// The R24 audit found that a network of 168 clinics got sample opening hours from the builder and one "Confirm all 168"
// click made them the business's own. The owner (or their office) now fills an hours file instead: one line per clinic,
// "Mon–Fri 08:00–17:00; Sat 09:00–13:00". These are the pure parts: no database, no file system. Every problem is a plain
// sentence for the site owner (it is shown beside the line of the file it came from).
import { foldDigits } from '../media/digits.js';

/** schema.org day names, the spec's own form (site-builder DAYS). */
export const WEEK = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const SHORT = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const DAY_WORDS = new Map([
  ...WEEK.map((d, i) => [d.toLowerCase(), i]), ...SHORT.map((d, i) => [d.toLowerCase(), i]),
  ['tues', 1], ['weds', 2], ['thur', 3], ['thurs', 3], ['mo', 0], ['tu', 1], ['we', 2], ['th', 3], ['fr', 4], ['sa', 5], ['su', 6],
]);
const DASH = /\s*[-–—]\s*/;
const TIME = /^(\d{1,2})[:.](\d{2})$/;

/** One clinic's hours ([{ days, opens, closes }]) as one line of text: "Mon–Fri 08:00–17:00; Sat 09:00–13:00". */
export function hoursText(hours) {
  if (!Array.isArray(hours)) return '';
  return hours.filter(h => h && Array.isArray(h.days) && h.days.length).map(h => {
    const idx = [...new Set(h.days.map(d => WEEK.indexOf(d)).filter(i => i >= 0))].sort((a, b) => a - b);
    const run = idx.length > 2 && idx.every((v, i) => !i || v === idx[i - 1] + 1);
    const days = run ? `${SHORT[idx[0]]}–${SHORT[idx.at(-1)]}` : idx.map(i => SHORT[i]).join(', ');
    return `${days} ${h.opens}–${h.closes}`;
  }).join('; ');
}

const dayOf = w => DAY_WORDS.get(String(w).trim().toLowerCase().replace(/\.$/, ''));
const clock = s => {
  const m = TIME.exec(String(s).trim());
  if (!m) return null;
  const h = Number(m[1]), min = Number(m[2]);
  if (h > 24 || min > 59 || (h === 24 && min)) return null;
  return `${String(h).padStart(2, '0')}:${m[2]}`;
};

/**
 * Text an owner typed → { hours: [{ days, opens, closes }] } or { problem: a plain sentence }. Groups are separated by
 * ";" (or a new line); each group is days, then opening and closing time: "Mon–Fri 08:00–17:00", "Mon, Wed, Fri
 * 8:30-16:00", "Saturday 09:00–13:00". Digits of any script are read as ASCII digits.
 */
export function parseHoursText(input) {
  const text = foldDigits(String(input ?? '')).replace(/[؛]/g, ';').replace(/[،、，]/g, ',').replace(/ /g, ' ').trim();
  if (!text) return { problem: 'no opening hours are written here.' };
  if (text.length > 400) return { problem: 'the opening hours are too long (at most 400 characters).' };
  const hours = [];
  for (const group of text.split(/\s*[;\n]\s*/).filter(Boolean)) {
    const m = /^(.*?)\s*(\d{1,2}[:.]\d{2})\s*[-–—]\s*(\d{1,2}[:.]\d{2})$/.exec(group);
    if (!m || !m[1].trim()) return { problem: `"${group.slice(0, 60)}" is not written as days then opening and closing time. Write it like "Mon–Fri 08:00–17:00; Sat 09:00–13:00".` };
    const opens = clock(m[2]), closes = clock(m[3]);
    if (!opens || !closes) return { problem: `"${group.slice(0, 60)}" has a time that does not exist. Write times as hours and minutes from 00:00 to 24:00, like 08:30.` };
    if (closes <= opens) return { problem: `"${group.slice(0, 60)}" closes before it opens. A clinic open past midnight is written as two groups, like "Fri 20:00–24:00; Sat 00:00–02:00".` };
    const days = new Set();
    for (const part of m[1].split(/\s*,\s*|\s+and\s+|\s*&\s*/i).filter(Boolean)) {
      const ends = part.split(DASH).filter(Boolean);
      if (ends.length > 2) return { problem: `"${part}" is not a day or a range of days. Write days like Mon, Tue, Wed, Thu, Fri, Sat and Sun, or a range like Mon–Fri.` };
      const at = ends.map(dayOf);
      const bad = ends.find((w, i) => at[i] === undefined);
      if (bad !== undefined) return { problem: `"${bad.slice(0, 30)}" is not a day of the week. Write the days as Mon, Tue, Wed, Thu, Fri, Sat or Sun (or the full English names).` };
      if (at.length === 1) days.add(at[0]);
      else for (let i = at[0]; ; i = (i + 1) % 7) { days.add(i); if (i === at[1]) break; }
    }
    hours.push({ days: [...days].sort((a, b) => a - b).map(i => WEEK[i]), opens, closes });
  }
  if (hours.length > 14) return { problem: 'there are more than 14 groups of opening hours; join the days that share the same times.' };
  return { hours };
}
