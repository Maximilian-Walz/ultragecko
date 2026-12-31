/**
 * Customisable geckos: one neon gecko drawn as SVG from three choices (colour, pattern,
 * pattern colour) and an optional crest. The shapes are drawn from the art
 * by scripts/draw-geckos.mjs; the glow is blurred copies of the neon tubes.
 *
 * The blurs are too slow to run per frame: turn the SVG into an image once and draw that.
 */
export type GeckoPattern = "dots" | "leopard" | "bands" | "stripe";

/**
 * idle: top-down (menus); asleep: curled up (no mic, silent, a free place); triumph: results
 * (winner, top titles); disappointed: sheepish, hand behind the head (results: last place);
 * listening / singing / streak: upright, mouth closed / open / head thrown back with eyes
 * shut (sing screen; same body and placement, so they swap without the figure moving).
 */
export const GECKO_POSES = ["listening", "singing", "streak", "idle", "triumph", "disappointed", "asleep"] as const;
export type GeckoPose = (typeof GECKO_POSES)[number];

/** Shapes of one pose, in pixels of the source art. */
export interface GeckoArt {
  /** Width and height of the source art. */
  size: number[];
  /** The part the picture shows, closely around the figure and its glow: left, top, width, height. */
  view: number[];
  /** The figure's one outline. */
  shape: string;
  patterns: Record<GeckoPattern, string>;
  /** Light skin on the head. */
  light: string;
  /** Line along the torso where it catches the light. */
  ridge: string;
  /** Where limbs meet the torso: soft shadow. */
  folds: string;
  /** Neon lines inside the figure: where a part lies in front of another, lips. */
  lines: string;
  /** Finer neon lines (brow, closed mouth). */
  thin: string;
  dark: string;
  /** Closed eye. */
  lid: string;
  crest: string;
  /** Centre, radii, tilt in degrees; optionally where the glint sits (-1 to 1). */
  eyes: number[][];
  /** Skin over half-closed eyes, and the edge of those lids. */
  cover: string;
  lash: string;
  farEye: string;
  /** Centre and radius. */
  nostrils: number[][];
  mouth: string;
  tongue: string;
  /** Where the feet light the floor: centre and half width. */
  ground: number[][];
}

/** Everything a gecko colour needs; picked by hand so each one looks like a lit tube. */
interface Neon {
  /** Tube colour. */
  line: string;
  /** Light it throws. */
  glow: string;
  body: string;
  /** White-hot centre. */
  core: string;
}

export const GECKO_COLORS = {
  blue: { line: "#25b4ff", glow: "#0a55ff", body: "#0a2fae", core: "#d8faff" },
  yellow: { line: "#ffd21f", glow: "#ff9d00", body: "#ffab08", core: "#fffcd0" },
  green: { line: "#4dff2e", glow: "#10d010", body: "#04760a", core: "#efffdc" },
  orange: { line: "#ff9a2e", glow: "#ff4a00", body: "#f65000", core: "#fff3c4" },
  pink: { line: "#ff6ad0", glow: "#ff1fa0", body: "#a30a6a", core: "#ffe9f8" },
  cyan: { line: "#4dfff0", glow: "#00c8d0", body: "#047a86", core: "#ecfffd" },
  violet: { line: "#b98cff", glow: "#7a2cff", body: "#4412a8", core: "#f4ecff" },
  red: { line: "#ff6a62", glow: "#ff1424", body: "#a00818", core: "#ffe8e2" },
} satisfies Record<string, Neon>;

export type GeckoColor = keyof typeof GECKO_COLORS;

/** A gecko as it is stored (game settings, phone) and sent (docs/mic-protocol.md). */
export interface GeckoAvatar {
  color: GeckoColor;
  pattern: GeckoPattern;
  /** `#rrggbb`. */
  patternColor: string;
  crest: boolean;
}

/** SVG markup of a gecko in the pose of `art`. `id` prefixes its internal ids: unique per SVG in a document. */
export function geckoSvg(art: GeckoArt, avatar: GeckoAvatar, id = "g"): string {
  const c: Neon = GECKO_COLORS[avatar.color];
  // Avatars come from phones: nothing but a plain colour may reach the markup.
  const mark = /^#[0-9a-f]{6}$/i.test(avatar.patternColor) ? avatar.patternColor : c.line;
  const [w, h] = art.size;
  const blur = (name: string, s: number) => `<filter id="${id}-${name}" filterUnits="userSpaceOnUse" x="0" y="0" width="${w}" height="${h}"><feGaussianBlur stdDeviation="${s}"/></filter>`;
  const body = (attrs: string) => `<use href="#${id}-b" ${attrs}/>`;
  const stroke = (d: string, width: number) => (d ? `<path d="${d}" stroke-width="${width}"/>` : "");
  /** All neon tubes in one colour. */
  const tube = (color: string, width: number, extra = "") =>
    `<g fill="none" stroke="${color}" stroke-width="${width}" stroke-linejoin="round" stroke-linecap="round" ${extra}>${body("")}` +
    `${stroke(art.lines, width * 0.85)}${stroke(art.thin, width * 0.55)}${stroke(avatar.crest ? art.crest : "", width * 0.55)}</g>`;
  const marks = `<path d="${art.patterns[avatar.pattern]}" fill="${mark}"`;
  const ground = art.ground.map(([x, y, r]) => `<ellipse cx="${x}" cy="${y}" rx="${r}" ry="${r * 0.2}" fill="${c.glow}"/>`).join("");
  // Roundness, over the markings too. Everything outside the figure, shifted, falls onto its
  // edge as a crescent: light from the upper left, shadow at the lower right.
  const rim = (dx: number, dy: number) => `<path d="M-99-99H${w + 99}V${h + 99}H-99z${art.shape}" fill-rule="evenodd" transform="translate(${dx} ${dy})"`;
  // A deep shade of the skin: black would look dirty on yellow and orange.
  const shade = `#${[1, 3, 5].map((i) => Math.round(parseInt(c.body.slice(i, i + 2), 16) * 0.4).toString(16).padStart(2, "0")).join("")}`;
  const volume =
    `<g filter="url(#${id}-round)">${rim(-15, -12)} fill="${shade}" opacity=".5"/>${rim(8, 7)} fill="${c.line}" opacity=".35"/>` +
    `<path d="${art.folds}" fill="none" stroke="${shade}" stroke-width="15" stroke-linecap="round" stroke-linejoin="round" opacity=".42"/>` +
    `<path d="${art.ridge}" fill="none" stroke="#fff" stroke-width="13" stroke-linecap="round" opacity=".06"/></g>`;
  const eyes = art.eyes
    .map(
      ([x, y, rx, ry, tilt, gx = 0.2, gy = -0.4]) =>
        `<g transform="translate(${x} ${y}) rotate(${tilt}) scale(${rx} ${ry})"><circle r="1" fill="#0c0508"/><circle r=".85" fill="url(#${id}-e)"/>` +
        `<circle cy="-.03" r=".58" fill="#080306"/><ellipse cx="${gx}" cy="${gy}" rx=".22" ry=".24" fill="#fff"/></g>`,
    )
    .join("");
  const lids =
    art.cover &&
    `<path d="${art.cover}" fill="${c.body}"/><path d="${art.cover}" fill="${c.line}" fill-opacity=".3" stroke="#0c0508" stroke-width="2"/>` +
      `<path d="${art.lash}" fill="none" stroke="#0c0508" stroke-width="5" stroke-linecap="round"/>`;
  const face =
    (art.mouth && `<path d="${art.mouth}" fill="url(#${id}-m)"/><path d="${art.tongue}" fill="url(#${id}-k)"/>`) +
    (art.farEye && `<path d="${art.farEye}" fill="#140807"/>`) +
    (art.dark && `<path d="${art.dark}" fill="none" stroke="#0c0508" stroke-width="2.2" stroke-linecap="round"/>`) +
    (art.lid && `<path d="${art.lid}" fill="none" stroke="#0c0508" stroke-width="5.5" stroke-linecap="round"/>`) +
    art.nostrils.map(([x, y, r]) => `<circle cx="${x}" cy="${y}" r="${r}" fill="#0c0508"/>`).join("");

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${art.view.join(" ")}" width="${art.view[2]}" height="${art.view[3]}"><defs>` +
    `<path id="${id}-b" d="${art.shape}"/><clipPath id="${id}-c">${body("")}</clipPath>` +
    blur("far", 10) + blur("near", 3.5) + blur("soft", 0.8) + blur("skin", 5) + blur("round", 7) +
    `<radialGradient id="${id}-e" cy=".7"><stop offset=".5" stop-color="#9a4c16"/><stop offset="1" stop-color="#3a160a"/></radialGradient>` +
    `<linearGradient id="${id}-m" x1=".6" y1="0" x2=".4" y2="1"><stop offset="0" stop-color="#74290f"/><stop offset="1" stop-color="#2a0606"/></linearGradient>` +
    `<linearGradient id="${id}-k" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ff7d95"/><stop offset="1" stop-color="#ee3560"/></linearGradient></defs>` +
    // Light on the floor and around the gecko, then the lit body.
    (ground && `<g filter="url(#${id}-skin)" opacity=".55">${ground}</g>`) +
    tube(c.glow, 14, `filter="url(#${id}-far)" opacity=".8"`) +
    body(`fill="${c.body}"`) +
    `<g clip-path="url(#${id}-c)">${body(`fill="none" stroke="${c.glow}" stroke-width="20" filter="url(#${id}-skin)"`)}` +
    body(`fill="none" stroke="${c.line}" stroke-width="9" filter="url(#${id}-near)" opacity=".55"`) +
    `<path d="${art.light}" fill="${c.line}" filter="url(#${id}-near)" opacity=".6"/>` +
    `<path d="${art.ridge}" fill="none" stroke="${c.line}" stroke-width="28" stroke-linecap="round" filter="url(#${id}-round)" opacity=".26"/>` +
    `${marks} filter="url(#${id}-near)" opacity=".35"/>${marks}/>${volume}</g>` +
    face +
    tube(c.glow, 7.5, `filter="url(#${id}-near)"`) +
    tube(c.line, 4.8, `filter="url(#${id}-soft)"`) +
    tube(c.core, 2.5) +
    eyes +
    lids +
    `</svg>`
  );
}
