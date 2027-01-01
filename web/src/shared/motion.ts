// CSS minification can rewrite 180ms as .18s. Web Animations always uses ms.
export function motionMs(value: string) {
  const match = /^(\d*\.?\d+)(ms|s)$/.exec(value.trim());
  if (!match) return 0;
  const ms = Number(match[1]) * (match[2] === "s" ? 1000 : 1);
  return Number.isFinite(ms) ? ms : 0;
}
