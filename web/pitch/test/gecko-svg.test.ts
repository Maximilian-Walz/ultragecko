// The customisable geckos (gecko/svg.ts): valid paths and safe, unique markup.
import assert from "node:assert/strict";
import { test } from "node:test";
import { GECKO_COLORS, GECKO_POSES, geckoSvg, type GeckoArt, type GeckoAvatar, type GeckoColor, type GeckoPose } from "../src/gecko/svg.ts";

const ART = Object.fromEntries(
  await Promise.all(GECKO_POSES.map(async (pose) => [pose, ((await import(`../src/gecko/art/${pose}.ts`)) as { art: GeckoArt }).art])),
) as Record<GeckoPose, GeckoArt>;
const avatar: GeckoAvatar = { color: "blue", pattern: "dots", patternColor: "#ff6a14", crest: false };
const ARGS: Record<string, number> = { M: 2, L: 2, C: 6, c: 6, Q: 4, A: 7, z: 0 };

/** Browsers silently stop drawing a path at its first error, so check every command. */
function checkPath(d: string, what: string): void {
  assert.match(d, /^M/, what);
  for (const [, cmd, args] of d.matchAll(/([a-zA-Z])([^a-zA-Z]*)/g)) {
    const n = args.match(/-?\d+(\.\d+)?/g) ?? [];
    assert.equal(n.length, ARGS[cmd], `${what}: ${cmd}${args}`);
    assert.equal(args.replace(/-?\d+(\.\d+)?/g, "").trim(), "", `${what}: ${cmd}${args}`);
  }
}

test("every path is complete", () => {
  for (const pose of GECKO_POSES) {
    const { shape, patterns, light, folds, lines, thin, dark, lid, cover, lash, crest, farEye, mouth, tongue } = ART[pose];
    checkPath(shape, `${pose} shape`);
    // The background shows through one opening inside the curl, and in the crook of the arm.
    assert.equal(shape.match(/M/g)?.length, pose === "asleep" || pose === "disappointed" ? 2 : 1, `${pose}: unbroken outline`);
    for (const [name, d] of Object.entries({ ...patterns, crest })) checkPath(d, `${pose} ${name}`);
    for (const [name, d] of Object.entries({ light, folds, lines, thin, dark, lid, cover, lash, farEye, mouth, tongue })) if (d) checkPath(d, `${pose} ${name}`);
  }
});

test("every pose draws in every colour, with the crest only when chosen", () => {
  for (const pose of GECKO_POSES)
    for (const color of Object.keys(GECKO_COLORS) as GeckoColor[]) {
      const svg = geckoSvg(ART[pose], { ...avatar, color });
      assert.ok(svg.includes(GECKO_COLORS[color].line));
      assert.doesNotMatch(svg, /undefined|NaN|null/);
      assert.ok(!svg.includes(ART[pose].crest));
      assert.ok(geckoSvg(ART[pose], { ...avatar, color, crest: true }).includes(ART[pose].crest));
    }
});

test("a pattern colour that is not a plain colour never reaches the markup", () => {
  assert.ok(!geckoSvg(ART.singing, { ...avatar, patternColor: '"/><script>' }).includes("<script"));
});

test("ids carry the prefix, and every reference has its target", () => {
  const svg = geckoSvg(ART.singing, avatar, "p2");
  const ids = [...svg.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.every((i) => i.startsWith("p2-")));
  for (const [, ref] of svg.matchAll(/(?:href="|url\()#([^")]+)/g)) assert.ok(ids.includes(ref), ref);
});
