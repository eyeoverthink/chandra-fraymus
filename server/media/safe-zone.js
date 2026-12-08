// 9:16 safe-zone check: text boxes ({x,y,w,h} px) must not overlap the platform UI bands.
export const DEFAULT_BANDS = Object.freeze({ top: 240, bottom: 420, right: 170, left: 65 });

export function checkSafeZone(textBoxes, { width = 1080, height = 1920, bands = {} } = {}) {
  const b = { ...DEFAULT_BANDS, ...bands };
  const violations = [];
  (Array.isArray(textBoxes) ? textBoxes : []).forEach((t, index) => {
    const x = Number(t?.x), y = Number(t?.y), w = Number(t?.w), h = Number(t?.h);
    if (![x, y, w, h].every(Number.isFinite)) { violations.push({ index, band: 'invalid' }); return; }
    if (w <= 0 || h <= 0) return; // empty box: nothing drawn, nothing to violate
    const x2 = x + w, y2 = y + h;
    if (y < b.top) violations.push({ index, band: 'top' });
    if (y2 > height - b.bottom) violations.push({ index, band: 'bottom' });
    if (x2 > width - b.right) violations.push({ index, band: 'right' });
    if (x < b.left) violations.push({ index, band: 'left' });
  });
  return { ok: violations.length === 0, violations };
}
