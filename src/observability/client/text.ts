export function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

export function orthoPath(points: readonly { x: number; y: number }[], corner = 6): string {
  if (points.length < 2) return '';
  const at = (p: { x: number; y: number }) => `${p.x.toFixed(1)} ${p.y.toFixed(1)}`;
  let d = `M${at(points[0])}`;
  for (let i = 1; i < points.length - 1; i++) {
    const [a, b, c] = [points[i - 1], points[i], points[i + 1]];
    const into = Math.hypot(b.x - a.x, b.y - a.y);
    const out = Math.hypot(c.x - b.x, c.y - b.y);
    const r = Math.min(corner, into / 2, out / 2);
    if (!r) continue;
    d += `L${at({ x: b.x - (b.x - a.x) / into * r, y: b.y - (b.y - a.y) / into * r })}`
      + `Q${at(b)} ${at({ x: b.x + (c.x - b.x) / out * r, y: b.y + (c.y - b.y) / out * r })}`;
  }
  return `${d}L${at(points.at(-1)!)}`;
}

export function cubicPath(points: readonly { x: number; y: number }[]): string {
  if (points.length !== 4) return orthoPath(points);
  const at = (p: { x: number; y: number }) => `${p.x.toFixed(1)} ${p.y.toFixed(1)}`;
  return `M${at(points[0])} C${at(points[1])} ${at(points[2])} ${at(points[3])}`;
}
