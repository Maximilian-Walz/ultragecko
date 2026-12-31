/** Turns a customisable gecko (gecko-svg.ts) into a finished picture. */
import { GECKO_ART } from "./gecko-paths";
import { geckoSvg, type GeckoAvatar, type GeckoPose } from "./gecko-svg";

/**
 * Draws a gecko once, so its slow blur filters never run again. `scale`: canvas pixels per
 * pixel of the art.
 */
export async function geckoSprite(pose: GeckoPose, avatar: GeckoAvatar, scale = 1): Promise<HTMLCanvasElement> {
  const url = URL.createObjectURL(new Blob([geckoSvg(pose, avatar)], { type: "image/svg+xml" }));
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const canvas = document.createElement("canvas");
    const [w, h] = GECKO_ART[pose].size;
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    canvas.getContext("2d")!.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally {
    URL.revokeObjectURL(url);
  }
}
