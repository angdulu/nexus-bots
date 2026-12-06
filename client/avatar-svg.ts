import type { AvatarId } from "../shared/avatars";
import { avatarBodies, type BodyTone } from "./avatar-bodies";

// Mirrors bighelp's BotLookRenderer: parts back to front in a 100 x 100 box, then capsule eyes on top.
const INK = "#1C1A19";
const cache = new Map<string, string>();

function paint(tone: BodyTone, main: string, accent: string): { color: string; opacity?: number } {
  switch (tone) {
    case "main": return { color: main };
    case "accent": return { color: accent };
    case "shade": return { color: "#000000", opacity: 0.16 };
    case "light": return { color: "#FFFFFF", opacity: 0.6 };
    case "ink": return { color: INK };
  }
}

function capsule(x: number, y: number, h: number, tilt: number): string {
  const w = h * 0.42;
  const r = w / 2;
  const f = (n: number) => n.toFixed(2);
  return `<path d="M${f(x - r)} ${f(y - h / 2 + r)}a${f(r)} ${f(r)} 0 0 1 ${f(w)} 0v${f(h - w)}a${f(r)} ${f(r)} 0 0 1 ${f(-w)} 0Z" fill="${INK}" transform="rotate(${tilt} ${x} ${y})"/>`;
}

export function defaultAvatarColor(id: AvatarId): string {
  return avatarBodies[id].main;
}

/** Self-contained SVG for a character. `color` replaces the body's main color; accents keep theirs. */
export function avatarSvg(id: AvatarId, color?: string): string {
  const key = `${id}|${color ?? ""}`;
  const cached = cache.get(key);
  if (cached) return cached;
  const body = avatarBodies[id];
  const main = color ?? body.main;
  const accent = body.accent ?? "#5B4636";
  const parts = body.parts.map((part) => {
    const { color: c, opacity } = paint(part.tone, main, accent);
    if (part.stroke !== undefined) {
      const alpha = opacity === undefined ? "" : ` stroke-opacity="${opacity}"`;
      return `<path d="${part.d}" fill="none" stroke="${c}"${alpha} stroke-width="${part.stroke}" stroke-linecap="round" stroke-linejoin="round"/>`;
    }
    const alpha = opacity === undefined ? "" : ` fill-opacity="${opacity}"`;
    const round = part.round ? ` stroke="${c}" stroke-width="${part.round}" stroke-linejoin="round"${opacity === undefined ? "" : ` stroke-opacity="${opacity}"`}` : "";
    return `<path d="${part.d}" fill="${c}"${alpha}${round}/>`;
  });
  const eyes = body.eyes.map(([x, y, h]) => capsule(x, y, h, body.eyeTilt));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><g transform="translate(50 50) rotate(${body.rotation}) translate(-50 -50)">${parts.join("")}${eyes.join("")}</g></svg>`;
  cache.set(key, svg);
  return svg;
}
