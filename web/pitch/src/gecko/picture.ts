/**
 * Pictures of customisable geckos (svg.ts). Each look and pose is drawn once, so its slow
 * blur filters never run again: into a canvas (`geckoSprite`), or kept as an image that many
 * places can show (`geckoImage`, `geckoPicture`).
 */
import { geckoSvg, type GeckoArt, type GeckoAvatar, type GeckoPose } from "./svg.ts";

/** Each pose is a file of its own: a page only loads the ones it shows. */
const ART: Record<GeckoPose, () => Promise<{ art: GeckoArt }>> = {
  listening: () => import("./art/listening.ts"),
  singing: () => import("./art/singing.ts"),
  streak: () => import("./art/streak.ts"),
  idle: () => import("./art/idle.ts"),
  triumph: () => import("./art/triumph.ts"),
  disappointed: () => import("./art/disappointed.ts"),
  asleep: () => import("./art/asleep.ts"),
};

/** Draws a gecko. `scale`: canvas pixels per pixel of the art. */
export async function geckoSprite(pose: GeckoPose, avatar: GeckoAvatar, scale = 1): Promise<HTMLCanvasElement> {
  const { art } = await ART[pose]();
  const url = URL.createObjectURL(new Blob([geckoSvg(art, avatar)], { type: "image/svg+xml" }));
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(art.view[2] * scale);
    canvas.height = Math.round(art.view[3] * scale);
    canvas.getContext("2d")!.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally {
    URL.revokeObjectURL(url);
  }
}

interface Picture {
  img: HTMLImageElement;
  /** Resolves when `img` can be drawn; also when that failed (then it stays empty). */
  ready: Promise<void>;
}

/** Pictures kept at most: every pose of four singers, and two each of a room full of players. */
const KEEP = 96;
/** The least recently used first. */
const pictures = new Map<string, Picture>();

function picture(pose: GeckoPose, a: GeckoAvatar): Picture {
  const key = [pose, a.color, a.pattern, a.patternColor, a.crest].join();
  let p = pictures.get(key);
  if (!p) {
    const img = new Image();
    p = { img, ready: draw(img, pose, a).catch((e: unknown) => console.error("gecko", pose, e)) };
    const oldest = pictures.size >= KEEP ? pictures.keys().next().value : undefined;
    if (oldest !== undefined) {
      const old = pictures.get(oldest)!;
      pictures.delete(oldest);
      void old.ready.then(() => URL.revokeObjectURL(old.img.src));
    }
  } else pictures.delete(key);
  pictures.set(key, p);
  return p;
}

async function draw(img: HTMLImageElement, pose: GeckoPose, a: GeckoAvatar): Promise<void> {
  const canvas = await geckoSprite(pose, a);
  const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done));
  if (!blob) throw new Error("no picture");
  img.src = URL.createObjectURL(blob);
  await img.decode();
}

/** The gecko's image for canvas drawing, one per look and pose; its `naturalWidth` is 0 until it is drawn. */
export function geckoImage(pose: GeckoPose, avatar: GeckoAvatar): HTMLImageElement {
  return picture(pose, avatar).img;
}

/** A new `<img>` of the gecko; it fills in once the picture is drawn. */
export function geckoPicture(pose: GeckoPose, avatar: GeckoAvatar, cls = ""): HTMLImageElement {
  const el = document.createElement("img");
  el.className = cls;
  el.alt = "";
  el.draggable = false;
  const { img, ready } = picture(pose, avatar);
  // At once if it is there, so a screen that builds itself anew does not flicker.
  if (img.src) el.src = img.src;
  else void ready.then(() => img.src && (el.src = img.src));
  return el;
}

/** Draws these geckos in these poses ahead of time; resolves when all are done (or failed). */
export async function loadGeckos(avatars: Iterable<GeckoAvatar>, poses: readonly GeckoPose[]): Promise<void> {
  await Promise.all([...avatars].flatMap((a) => poses.map((pose) => picture(pose, a).ready)));
}
