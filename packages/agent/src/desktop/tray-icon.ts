import { nativeImage } from 'electron';

const segments = [
  [4, 7, 6, 5], [6, 5, 13, 5], [11, 3, 13, 5], [11, 7, 13, 5],
  [14, 11, 12, 13], [12, 13, 5, 13], [7, 11, 5, 13], [7, 15, 5, 13],
] as const;

function iconBitmap(scale: number, template: boolean) {
  const size = 18 * scale;
  const pixels = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const px = (x + 0.5) / scale;
    const py = (y + 0.5) / scale;
    const distance = Math.min(...segments.map(([ax, ay, bx, by]) => {
      const dx = bx - ax;
      const dy = by - ay;
      const part = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
      return Math.hypot(px - ax - part * dx, py - ay - part * dy);
    }));
    const stroke = Math.max(0, Math.min(1, (0.8 - distance) * scale + 0.5));
    const corner = Math.hypot(Math.max(Math.abs(px - 9) - 4.5, 0), Math.max(Math.abs(py - 9) - 4.5, 0));
    const background = template ? 0 : Math.max(0, Math.min(1, (3.75 - corner) * scale + 0.5));
    const alpha = stroke + background * (1 - stroke);
    const offset = (y * size + x) * 4;
    pixels[offset + 3] = Math.round(255 * alpha);
    if (!template) {
      pixels[offset] = Math.round(255 * stroke + 83 * background * (1 - stroke));
      pixels[offset + 1] = Math.round(248 * stroke + 36 * background * (1 - stroke));
      pixels[offset + 2] = Math.round(246 * stroke + 54 * background * (1 - stroke));
    }
  }
  return nativeImage.createFromBitmap(pixels, { width: size, height: size, scaleFactor: scale });
}

export function createTrayIcon() {
  const template = process.platform === 'darwin';
  const icon = iconBitmap(1, template);
  icon.addRepresentation({ scaleFactor: 2, buffer: iconBitmap(2, template).toPNG({ scaleFactor: 2 }) });
  icon.setTemplateImage(template);
  return icon;
}
