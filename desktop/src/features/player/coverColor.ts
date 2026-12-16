export const DEFAULT_MINI_ACCENT = "rgb(88 54 168)";

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return [h / 6, s, l];
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  if (s === 0) {
    const v = Math.round(l * 255);
    return [v, v, v];
  }
  const hue2rgb = (p: number, q: number, t: number) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [
    Math.round(hue2rgb(p, q, h + 1 / 3) * 255),
    Math.round(hue2rgb(p, q, h) * 255),
    Math.round(hue2rgb(p, q, h - 1 / 3) * 255),
  ];
}

/**
 * Extracts a contrast-safe ambient glow color from album artwork (16x16 downsample + HSL clamp
 * so crisp white text stays readable over the bottom radial gradient).
 */
export async function extractCoverAccent(src: string): Promise<string> {
  if (!src) return DEFAULT_MINI_ACCENT;
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.crossOrigin = "anonymous";
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("image load failed"));
      el.src = src;
    });

    const canvas = document.createElement("canvas");
    canvas.width = 16;
    canvas.height = 16;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return DEFAULT_MINI_ACCENT;
    ctx.drawImage(img, 0, 0, 16, 16);
    const { data } = ctx.getImageData(0, 0, 16, 16);

    let rSum = 0;
    let gSum = 0;
    let bSum = 0;
    let count = 0;
    let rAll = 0;
    let gAll = 0;
    let bAll = 0;
    const total = data.length / 4;

    for (let i = 0; i < data.length; i += 4) {
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const a = data[i + 3];
      if (a < 128) continue;
      rAll += r;
      gAll += g;
      bAll += b;
      const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
      if (lum > 0.08 && lum < 0.88) {
        rSum += r;
        gSum += g;
        bSum += b;
        count += 1;
      }
    }

    const avgR = count > 0 ? rSum / count : rAll / Math.max(total, 1);
    const avgG = count > 0 ? gSum / count : gAll / Math.max(total, 1);
    const avgB = count > 0 ? bSum / count : bAll / Math.max(total, 1);

    const [h, s, l] = rgbToHsl(avgR, avgG, avgB);
    const clampedS = Math.min(Math.max(s, 0.30), 0.62);
    const clampedL = Math.min(Math.max(l, 0.26), 0.38);
    const [r, g, b] = hslToRgb(h, clampedS, clampedL);
    return `rgb(${r} ${g} ${b})`;
  } catch {
    return DEFAULT_MINI_ACCENT;
  }
}
