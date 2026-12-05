// Pixel-art icons, drawn as grids ("#" = filled). Rendered as SVG squares with crisp edges in
// the current text colour, so they stay sharp at any scale and follow the theme. Used instead of
// emoji, which look different on every OS and don't match the rest of the UI.

const ICONS = {
  check: [
    ".........",
    ".......##",
    "......##.",
    ".....##..",
    "##..##...",
    ".####....",
    "..##.....",
  ],
  person: [
    "...###...",
    "..#####..",
    "..#####..",
    "...###...",
    ".........",
    ".#######.",
    "#########",
    "#########",
  ],
  calendar: [
    ".#.....#.",
    "#########",
    "#########",
    "#.......#",
    "#.#.#.#.#",
    "#.......#",
    "#.#.#.#.#",
    "#.......#",
    "#########",
  ],
  lock: [
    "...###...",
    "..#...#..",
    "..#...#..",
    "#########",
    "#########",
    "####.####",
    "####.####",
    "#########",
  ],
  clock: [
    "#.#####.#",
    ".#.....#.",
    "#...#...#",
    "#...#...#",
    "#...###.#",
    "#.......#",
    ".#.....#.",
    "..#####..",
  ],
  close: [
    "##....##",
    "###..###",
    ".######.",
    "..####..",
    ".######.",
    "###..###",
    "##....##",
  ],
  bell: [
    "....#....",
    "..#####..",
    ".#######.",
    ".#######.",
    ".#######.",
    "#########",
    "#########",
    ".........",
    "...###...",
  ],
  pencil: [
    "......##.",
    ".....####",
    "....####.",
    "...####..",
    "..####...",
    ".####....",
    "#.##.....",
    "##.......",
  ],
  dots: [
    "##..##..##",
    "##..##..##",
  ],
  arrow: [
    ".....#...",
    ".....##..",
    "########.",
    "#########",
    "########.",
    ".....##..",
    ".....#...",
  ],
} as const;

export type IconName = keyof typeof ICONS;

/** Horizontal runs of filled cells, so a 9x9 icon is a handful of rects rather than ~40. */
function runs(grid: readonly string[]): [number, number, number][] {
  const out: [number, number, number][] = [];
  grid.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      if (row[x] !== "#") continue;
      let w = 1;
      while (row[x + w] === "#") w++;
      out.push([x, y, w]);
      x += w - 1;
    }
  });
  return out;
}

/** `scale` = screen pixels per icon pixel (2 = a 9x9 icon drawn 18x18). */
export function PixelIcon({ name, scale = 2, title }: { name: IconName; scale?: number; title?: string }) {
  const grid = ICONS[name];
  const w = Math.max(...grid.map((r) => r.length));
  const h = grid.length;
  return (
    <svg
      className="px-icon"
      width={w * scale}
      height={h * scale}
      viewBox={`0 0 ${w} ${h}`}
      shapeRendering="crispEdges"
      fill="currentColor"
      role={title ? "img" : undefined}
      aria-hidden={title ? undefined : true}
      aria-label={title}
    >
      {runs(grid).map(([x, y, rw]) => (
        <rect key={`${x}-${y}`} x={x} y={y} width={rw} height={1} />
      ))}
    </svg>
  );
}
