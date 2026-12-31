/**
 * Draws the customisable geckos' shapes from the neon art: node scripts/draw-geckos.mjs
 *
 * The drawing comes from the green gecko in assets/geckos/<pose>/day.png: the white-hot core
 * of its tubes is the only thing bright in red AND green, so min(r, g) finds the outline. Its
 * gaps are closed and the shape is redrawn as one smooth line; lines inside the body are not
 * taken from the art but listed per pose (only where one part lies in front of another).
 * Red markings become the "bands" pattern; stripe and spots are laid over the body here.
 *
 * Output (checked in, rerun after a change): web/pitch/src/gecko/art/<pose>.ts, one file per
 * pose so that a page only loads the poses it shows; drawn by web/pitch/src/gecko/svg.ts.
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { inflateSync } from "node:zlib";

const ROOT = path.resolve(import.meta.dirname, "..");
const OUT = path.join(ROOT, "web/pitch/src/gecko/art");
const { cos, sin, PI, min, max, abs } = Math;
/** Math.hypot is many times slower, and this runs millions of times. */
const hypot = (x, y) => Math.sqrt(x * x + y * y);

// ---- Poses, in pixels of the source art ----
/** What a pose may leave out. */
const plain = {
  gaps: { body: 7, toes: 2.5 }, holes: [], bridges: [], newHands: [], feet: [], ground: [], redraw: [], limbs: [], drawBands: false, cutouts: [],
  lines: "", thin: "", dark: "", lid: "", eyes: [], cover: "", lash: "", farEye: "", mouth: "", mouthArea: [], tongue: "", stripes: [],
};
/**
 * The standing gecko: listening, singing and streak swap in place on the sing screen, so they
 * share everything below the neck. `nape` and `throat` lead from the head into the body,
 * `cheek` closes the gap at the back of the head.
 */
const standing = ({ nape, throat, cheek, lines, ...head }) => ({
  ...plain,
  hands: [[62, 295, 46], [350, 292, 38], [108, 572, 58], [330, 535, 58]],
  // How far to reach to close gaps in the tubes (px to each side).
  gaps: { body: 7, toes: 2.5 },
  holes: [[110, 425]],
  bridges: [[[178, 366], [181, 380], [181, 398]], cheek],
  // New hands instead of the art's (cut off at the wrist by a disc): relaxed, seen half from
  // the side, so the fingers bunch up and not all of them show. Fingers: direction in
  // degrees, length, pad.
  newHands: [
    { cut: [57, 293, 45], palm: [90, 294, 9.5], wrist: [112, 285, 10], fingers: [[232, 29, 6.4], [180, 44, 7.4], [152, 43, 7], [124, 31, 6.2]] },
    { cut: [359, 288, 45], palm: [326, 290, 9.5], wrist: [304, 278, 10], fingers: [[-42, 31, 6.4], [6, 43, 7.4], [33, 43, 7], [62, 32, 6.2]] },
  ],
  // Seen from the side, a foot on the ground is flat: squash the splayed toes below the ankle.
  feet: [{ x: [20, 215], y: 546, flat: 0.56 }, { x: [250, 409], y: 503, flat: 0.56 }],
  ground: [[112, 580, 62], [330, 536, 58]],
  // Stretches of the outline drawn anew, from one point on it to another.
  redraw: [
    // Nape to the left arm.
    [...nape, [146, 199], [152, 215], [147, 233], [135, 251], [119, 266], [104, 277], [94, 280]],
    // Left arm, armpit, flank, into the inside of the tail.
    [[95, 302], [112, 298], [138, 288], [155, 276], [167, 276], [175, 289], [181, 315], [184, 346], [181, 380], [171, 414], [152, 443], [128, 461], [106, 465]],
    // Throat, shoulder, right arm.
    [...throat, [221, 205], [238, 216], [257, 226], [276, 240], [294, 257], [310, 270], [321, 275]],
    // Right arm's underside, armpit, flank, hip, thigh.
    [[321, 298], [310, 296], [297, 289], [283, 280], [271, 273], [264, 277], [265, 291], [274, 313], [282, 338], [285, 362], [283, 383], [279, 401], [279, 413], [288, 421], [303, 427], [316, 439], [323, 458], [327, 480], [331, 501]],
    // Right shin, crotch, left leg.
    [[313, 504], [306, 486], [295, 471], [277, 463], [255, 461], [234, 464], [216, 473], [198, 487], [173, 507], [153, 528], [139, 548]],
    // Tail, running in behind the leg.
    [[78, 499], [92, 507], [107, 513], [121, 519], [120, 530], [116, 543]],
  ],
  head: (x, y) => y < 182,
  // Down the belly, ending between the legs; the limbs carry their own markings.
  spine: [[196, 188, 20], [209, 222, 29], [225, 256, 36], [235, 293, 41], [239, 332, 43], [238, 370, 43], [233, 406, 38], [226, 446, 26]],
  // Arms, then legs.
  limbs: [[[158, 240, 15], [138, 268, 13], [112, 286, 9]], [[244, 236, 15], [276, 260, 13], [306, 280, 9]], [[178, 446, 20], [156, 484, 17], [134, 522, 11], [126, 546, 8]], [[270, 432, 19], [303, 446, 16], [318, 474, 12], [325, 502, 8]]],
  drawBands: true,
  folds: "M173 278Q160 262 156 238M265 280Q252 262 252 236M279 411Q266 426 262 456M214 474Q196 462 184 432",
  tail: [[128, 492, 17], [92, 488, 17], [62, 466, 16], [50, 430, 15], [56, 396, 13]],
  // The leg runs on from the flank, in front of the tail.
  lines: "M172 411Q161 446 144 480Q132 502 123 520" + lines,
  // Spots below this height are placed first and do not depend on the head.
  shared: 215,
  ...head,
});
const POSES = {
  listening: standing({
    nape: [[112, 173], [128, 187]],
    throat: [[238, 165], [221, 177], [210, 187], [212, 197]],
    cheek: [[102, 150], [105, 163], [113, 175]],
    lines: "",
    thin: "M164 149Q166 156 176 157Q226 160 261 131M139 111Q142 95 161 92Q179 92 187 106",
    eyes: [[164.7, 119.5, 21.5, 21.5, 0]],
    nostrils: [[238, 118, 2.6]],
    noSpots: [[164, 119, 25], [180, 157, 7], [205, 157, 7], [230, 150, 7], [250, 138, 7], [238, 118, 5]],
    crest: [[106, 160], [138, 96], [186, 86], [216, 89]],
  }),
  singing: standing({
    nape: [[112, 176], [131, 185]],
    throat: [[222, 153], [208, 163], [204, 175], [209, 190]],
    cheek: [[82, 134], [86, 149], [96, 162]],
    lines: "M221 56L157 131Q206 142 247 125",
    thin: "M102 88Q104 66 125 61Q138 60 147 67",
    eyes: [[128.5, 92.5, 21.5, 21.5, 0]],
    nostrils: [[194, 49, 2.6]],
    mouth: "M221 56L157 131Q206 142 247 125Q251 114 233 104Q222 99 220 95z",
    mouthArea: [[224, 50], [154, 131], [206, 140], [252, 126], [233, 104], [222, 94]],
    tongue: "M170 126C171 113 187 110 196 105C212 100 231 112 232 126C214 133 186 133 170 126z",
    noSpots: [[128, 92, 24], [185, 115, 24], [210, 85, 24], [220, 118, 26]],
    crest: [[95, 158], [124, 58], [158, 43], [184, 37]],
  }),
  streak: standing({
    nape: [[104, 175], [122, 188]],
    throat: [[236, 156], [217, 169], [207, 179], [211, 192]],
    cheek: [[89, 154], [93, 164], [102, 174]],
    lines: "M213 41Q199 44 191 60L153 140Q207 153 257 134",
    thin: "",
    lid: "M108 117Q121 88 151 88",
    eyes: [],
    nostrils: [[184, 47, 2.6]],
    mouth: "M213 42Q200 45 192 60L154 140Q207 152 256 134Q260 124 248 114L228 102Q224 90 222 66Q219 48 213 42z",
    mouthArea: [[214, 38], [190, 56], [150, 141], [206, 153], [260, 134], [250, 112], [230, 100], [223, 60]],
    tongue: "M177 138C178 123 194 118 205 116C217 105 241 110 248 125C250 141 196 146 177 138z",
    noSpots: [[110, 112, 12], [118, 99, 13], [132, 90, 13], [148, 88, 12], [175, 122, 18], [190, 95, 18], [205, 65, 14], [200, 130, 24], [235, 126, 24], [215, 95, 22]],
    crest: [[93, 158], [116, 72], [143, 55], [170, 40]],
  }),
  idle: {
    ...plain,
    hands: [[68, 318, 56], [326, 108, 58], [142, 495, 50], [366, 622, 58]],
    gaps: { body: 9, toes: 3 },
    holes: [],
    bridges: [[[254, 170], [258, 184]]],
    feet: [],
    ground: [],
    newHands: [],
    redraw: [],
    lines: "",
    thin: "M122 160Q129 176 128 188Q131 212 147 227Q168 246 198 254",
    lid: "",
    mouthArea: [],
    dark: "M138 148Q139 163 144 174M168 216Q178 224 188 241",
    eyes: [[154, 196, 17, 21, -8]],
    farEye: "M221 135Q238 145 252 169Q256 152 246 141Q236 133 221 135z",
    nostrils: [[133.5, 141, 2.8], [167, 120.5, 2.8]],
    mouth: "",
    tongue: "",
    noSpots: [[154, 196, 24], [243, 150, 16]],
    head: (x, y) => y + 0.75 * x < 412,
    limbs: [],
    drawBands: false,
    folds: "M280 238Q299 252 313 270M208 286Q224 304 231 334M242 440Q238 474 224 504M321 507Q300 524 286 552",
    spine: [[252, 250, 26], [276, 284, 36], [297, 320, 44], [310, 360, 48], [312, 402, 49], [301, 450, 45], [280, 490, 36], [260, 526, 28], [240, 566, 22]],
    tail: [[208, 606, 21], [156, 648, 20], [122, 700, 18], [136, 750, 15], [186, 774, 10], [232, 760, 6]],
    stripes: [[[150, 122], [180, 142], [212, 178], [238, 226]]],
    crest: [[172, 118], [214, 134], [257, 176], [281, 224]],
  },
  triumph: {
    ...plain,
    hands: [[77, 206, 48], [347, 235, 48], [100, 656, 55], [293, 681, 56]],
    bridges: [[[160, 323], [153, 336], [149, 352]], [[281, 196], [287, 212], [288, 228]], [[252, 455], [268, 482], [289, 516]], [[288, 514], [297, 524], [312, 532]], [[262, 331], [256, 338]], [[302, 603], [310, 603]], [[195, 558], [215, 572], [237, 586]], [[185, 288], [190, 288]], [[189, 268], [203, 263]], [[83, 631], [90, 630], [96, 626]]],
    feet: [{ x: [0, 205], y: 628, flat: 0.56 }, { x: [215, 400], y: 648, flat: 0.56 }],
    ground: [[100, 658, 58], [292, 682, 58]],
    redraw: [
      // Left arm: crook to the throat, elbow to the flank.
      [[102, 231], [110, 247], [120, 263], [129, 273], [143, 275], [160, 272], [177, 269], [191, 266], [198, 258], [194, 248], [182, 239], [168, 231]],
      [[84, 241], [90, 257], [97, 275], [106, 292], [119, 302], [135, 306], [149, 312], [156, 323], [154, 338], [147, 356], [139, 378]],
      // Right arm: nape to the crook, elbow to the flank.
      [[284, 222], [285, 236], [281, 250], [280, 260], [287, 267], [299, 272], [311, 272], [319, 263], [323, 249]],
      [[334, 268], [330, 284], [321, 300], [307, 310], [290, 315], [271, 322], [258, 334], [250, 353], [243, 378]],
    ],
    head: (x, y) => y < 255 && x > 140 && x < 300,
    // Lips; the leg in front of the tail.
    lines: "M151 157Q168 156 184 177Q204 203 220 222Q180 226 147 209M289 516Q297 556 303 603",
    lid: "M213 184Q235 187 246 207",
    nostrils: [[174.6, 151, 2.8]],
    mouth: "M152 158Q168 156 184 177Q204 203 220 222Q180 226 148 209L147 200Q156 202 162 199L152 168z",
    mouthArea: [[146, 152], [170, 154], [188, 175], [224, 224], [180, 228], [142, 210], [142, 194], [156, 194]],
    tongue: "M158 207C164 199 176 197 184 200C196 201 205 210 211 218C192 220 170 217 158 207z",
    noSpots: [[214, 184, 12], [228, 188, 12], [240, 197, 12], [246, 208, 11], [165, 175, 18], [165, 208, 20], [195, 205, 20], [215, 220, 12]],
    spine: [[238, 285, 24], [226, 320, 32], [208, 362, 44], [196, 410, 48], [199, 458, 48], [212, 505, 44], [226, 545, 30]],
    limbs: [[[166, 293, 15], [126, 277, 13], [98, 242, 11]], [[268, 297, 15], [304, 286, 13], [327, 260, 11]], [[160, 535, 22], [122, 560, 20], [115, 605, 15]], [[258, 575, 22], [275, 615, 17], [288, 642, 13]]],
    drawBands: true,
    folds: "M158 318Q166 298 184 280M256 330Q262 306 278 282M152 510Q166 540 194 560M226 545Q230 568 240 586",
    tail: [[312, 565, 26], [348, 567, 25], [383, 550, 23], [407, 516, 20], [413, 478, 18], [396, 446, 15], [362, 431, 11]],
    crest: [[288, 232], [282, 195], [245, 161], [195, 141]],
  },
  disappointed: {
    ...plain,
    hands: [[327, 372, 38], [210, 547, 55], [339, 539, 55]],
    // The crook of the raised arm.
    cutouts: [[[143, 142], [157, 133], [170, 123], [177, 134], [186, 144], [195, 153], [177, 154], [159, 149]]],
    newHands: [{ cut: [329, 373, 29], palm: [330, 349, 9.5], wrist: [328, 336, 10], fingers: [[124, 30, 4.8], [100, 42, 5.4], [78, 41, 5.4], [48, 25, 4.8]] }],
    redraw: [
      // Shoulder and outside of the hanging arm; its inside, running up to where it leaves the body.
      [[298, 188], [286, 193], [285, 201], [294, 210], [304, 226], [314, 248], [323, 273], [331, 300], [337, 322], [340, 338], [341, 351]],
      [[295, 372], [297, 350], [299, 331], [302, 318], [307, 321], [313, 331], [318, 342], [320, 353]],
    ],
    feet: [{ x: [155, 262], y: 528, flat: 0.56 }, { x: [262, 415], y: 520, flat: 0.56 }],
    ground: [[210, 555, 54], [340, 545, 54]],
    head: (x, y) => within([[163, 75], [163, 100], [185, 140], [218, 165], [262, 187], [330, 160], [345, 110], [330, 70], [250, 25], [180, 50]], x, y),
    // Chin in front of arm and neck; hanging arm; leg in front of the tail.
    lines: "M164 98Q164 112 170 123M194 152Q228 180 286 193M302 318Q298 272 281 236M188 400Q182 435 187 465Q190 482 191 494",
    thin: "M192 143Q200 139 211 147Q234 161 264 163Q293 163 309 176",
    eyes: [[225.5, 107.5, 29, 29, 0, 0.35, 0.36], [321, 128, 12.5, 20, 0, 0.3, 0.4]],
    cover: "M195 95Q229 97 257 119A33 33 0 1 0 195 95zM306 130Q322 127 337 133A15 23 0 0 0 306 130z",
    lash: "M190 94Q228 97 260 122M305 131Q321 127 337 134",
    nostrils: [[276, 149, 2.6], [306, 153, 2.4]],
    noSpots: [[226, 105, 35], [321, 126, 24], [195, 136, 7], [215, 150, 7], [235, 162, 7], [255, 168, 7], [275, 168, 7], [295, 170, 7], [276, 152, 6], [306, 156, 6]],
    spine: [[234, 196, 26], [243, 235, 38], [249, 275, 45], [251, 318, 48], [248, 362, 48], [245, 400, 42], [244, 440, 24]],
    limbs: [[[184, 184, 13], [152, 163, 13], [128, 140, 11]], [[297, 232, 13], [310, 285, 11], [323, 332, 9]], [[210, 440, 22], [212, 485, 19], [211, 525, 11]], [[285, 440, 24], [308, 475, 18], [318, 515, 11]]],
    drawBands: true,
    folds: "M187 208Q196 190 210 172M302 314Q292 255 276 222M232 462Q232 440 222 418M256 446Q275 425 290 396M180 150Q215 182 262 200",
    tail: [[168, 458, 22], [135, 488, 20], [95, 499, 18], [55, 520, 17], [72, 545, 14], [110, 558, 8]],
    crest: [[172, 76], [222, 38], [245, 34], [295, 52]],
  },
  asleep: {
    ...plain,
    hands: [[85, 440, 42], [193, 424, 26], [192, 485, 56]],
    // The background seen inside the curl.
    holes: [[130, 523], [237, 362]],
    bridges: [[[76, 478], [74, 468], [73, 460]], [[89, 420], [92, 409]], [[90, 431], [98, 427]], [[129, 424], [131, 417]], [[97, 458], [99, 442]]],
    newHands: [{ cut: [195, 421, 24], palm: [205, 407, 7.5], wrist: [221, 426, 9], fingers: [[211, 28, 3.7], [180, 34, 4], [150, 31, 4], [118, 24, 3.7]] }],
    redraw: [
      // Chest and crook of the arm, down to the wrist.
      [[224, 346], [237, 346], [249, 351], [257, 362], [263, 376], [250, 378], [236, 376], [223, 378], [214, 386], [208, 397]],
      // Wrist, going behind the knee; down the shin; back along the foot to its first toe.
      [[203, 420], [210, 417], [217, 416], [218, 417], [216, 428], [214, 442], [212, 455], [211, 457], [203, 456], [193, 451], [184, 444], [179, 436], [173, 432]],
    ],
    head: (x, y) => within([[66, 350], [120, 260], [200, 240], [236, 246], [225, 325], [163, 397], [130, 418], [90, 405], [80, 380]], x, y),
    // Chin over the neck and over the hand; arm on the chest; leg in front of arm and belly;
    // hand on the tip of the tail.
    lines: "M226 323Q222 336 214 348M86 400Q95 414 112 418Q124 421 134 417M283 343Q297 370 296 388Q294 404 280 405L264 406M218 417Q221 411 226 408Q240 398 264 407Q282 415 299 432M69 455Q70 468 80 469Q92 467 92 456Q93 446 101 441",
    thin: "M176 380Q155 404 124 412",
    lid: "M145 372Q180 366 184 330",
    nostrils: [[119, 402, 2.8], [93, 398, 2.6]],
    noSpots: [[145, 372, 12], [160, 368, 12], [173, 358, 12], [181, 345, 12], [184, 331, 11], [130, 410, 8], [150, 402, 8], [170, 387, 8], [119, 402, 6], [93, 398, 6]],
    spine: [[262, 278, 28], [288, 291, 34], [322, 322, 38], [345, 365, 44], [353, 418, 47], [346, 470, 44], [320, 520, 34]],
    folds: "M232 322Q222 345 205 362M290 340Q304 370 302 396M262 412Q284 420 302 438M243 450Q268 474 292 486",
    tail: [[300, 545, 29], [260, 565, 26], [200, 575, 26], [150, 560, 24], [112, 530, 19], [92, 500, 14]],
    crest: [[228, 243], [165, 254], [140, 268], [98, 312]],
  },
};

// ---- Art ----
/** Decodes an 8-bit RGB PNG (what the art is). */
function readPng(file) {
  const b = readFileSync(file);
  const w = b.readUInt32BE(16), h = b.readUInt32BE(20);
  if (b[24] !== 8 || b[25] !== 2 || b[28] !== 0) throw new Error(`${file}: expected a plain 8-bit RGB PNG`);
  const idat = [];
  for (let at = 8; at < b.length; at += 12 + b.readUInt32BE(at)) if (b.toString("latin1", at + 4, at + 8) === "IDAT") idat.push(b.subarray(at + 8, at + 8 + b.readUInt32BE(at)));
  const raw = inflateSync(Buffer.concat(idat)), row = w * 3, px = new Uint8Array(row * h);
  for (let y = 0; y < h; y++) {
    const kind = raw[y * (row + 1)];
    for (let i = 0; i < row; i++) {
      const left = i < 3 ? 0 : px[y * row + i - 3], up = y ? px[(y - 1) * row + i] : 0, corner = y && i >= 3 ? px[(y - 1) * row + i - 3] : 0;
      const p = left + up - corner, pa = abs(p - left), pb = abs(p - up), pc = abs(p - corner);
      const guess = [0, left, up, (left + up) >> 1, pa <= pb && pa <= pc ? left : pb <= pc ? up : corner][kind];
      px[y * row + i] = raw[y * (row + 1) + 1 + i] + guess;
    }
  }
  return { w, h, px };
}
/** Distance of every pixel to the nearest one that is `on`. */
function distances(on, w, h) {
  const d = Float32Array.from(on, (v) => (v ? 0 : 1e6)), D = Math.SQRT2;
  const relax = (i, x, y, dx, dy, c) => {
    if (x + dx >= 0 && x + dx < w && y + dy >= 0 && y + dy < h) d[i] = min(d[i], d[i + dy * w + dx] + c);
  };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (const [dx, dy, c] of [[-1, 0, 1], [0, -1, 1], [-1, -1, D], [1, -1, D]]) relax(y * w + x, x, y, dx, dy, c);
  for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) for (const [dx, dy, c] of [[1, 0, 1], [0, 1, 1], [1, 1, D], [-1, 1, D]]) relax(y * w + x, x, y, dx, dy, c);
  return d;
}
function blur(src, w, h, s) {
  const r = Math.ceil(s * 3), k = Array.from({ length: 2 * r + 1 }, (_, i) => Math.exp(-((i - r) ** 2) / (2 * s * s))), sum = k.reduce((a, b) => a + b);
  const pass = (a, dx, dy) => a.map((_, i) => {
    const x = i % w, y = (i / w) | 0;
    let v = 0;
    for (let q = -r; q <= r; q++) v += k[q + r] * a[min(h - 1, max(0, y + dy * q)) * w + min(w - 1, max(0, x + dx * q))];
    return v / sum;
  });
  return pass(pass(Float32Array.from(src), 1, 0), 0, 1);
}
/** Reads a grid between its pixels. */
const sampler = (d, w, h) => (x, y) => {
  const [cx, cy] = [min(w - 1.001, max(0, x)), min(h - 1.001, max(0, y))], i = (cy | 0) * w + (cx | 0), [u, v] = [cx % 1, cy % 1];
  return (d[i] * (1 - u) + d[i + 1] * u) * (1 - v) + (d[i + w] * (1 - u) + d[i + w + 1] * u) * v;
};
/** Whether a point lies in a polygon. */
function within(p, x, y) {
  let hit = false;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    const [ax, ay] = p[j], [bx, by] = p[i];
    if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) hit = !hit;
  }
  return hit;
}
/** Pixels of the figure: all that the tubes enclose once their gaps are closed. */
function figure(wall, w, h, pose) {
  const near = distances(wall, w, h);
  // Reach across gaps: far on the body, barely between the toes, and gradually in between.
  const { body, toes } = pose.gaps;
  const reach = near.map((_, i) => min(body, ...pose.hands.map(([x, y, r]) => toes + max(0, hypot((i % w) - x, ((i / w) | 0) - y) - r) * 0.3)));
  const out = new Uint8Array(w * h), todo = [0, w - 1, (h - 1) * w, h * w - 1, ...pose.holes.map(([x, y]) => y * w + x)];
  while (todo.length) {
    const i = todo.pop(), x = i % w;
    if (i < 0 || i >= w * h || out[i] || near[i] <= reach[i]) continue;
    out[i] = 1;
    if (x) todo.push(i - 1);
    if (x < w - 1) todo.push(i + 1);
    todo.push(i - w, i + w);
  }
  for (const [x, y] of pose.spine) if (out[Math.round(y) * w + Math.round(x)]) throw new Error(`the outline leaks: raise gaps or add a bridge (at ${x}, ${y})`);
  // Back by as much, and on to the middle of the tube.
  return distances(out, w, h).map((d, i) => (d > reach[i] + 3 ? 1 : 0));
}

// ---- Geometry ----
/** Smooth curve through points of any dimension, sampled evenly per segment. */
function curve(p, per = 14) {
  const out = [];
  for (let i = 0; i < p.length - 1; i++) {
    const [a, b, c, d] = [p[max(0, i - 1)], p[i], p[i + 1], p[min(p.length - 1, i + 2)]];
    for (let k = 0; k < per; k++) {
      const t = k / per;
      out.push(b.map((_, j) => 0.5 * (2 * b[j] + (c[j] - a[j]) * t + (2 * a[j] - 5 * b[j] + 4 * c[j] - d[j]) * t * t + (3 * b[j] - a[j] - 3 * c[j] + d[j]) * t * t * t)));
    }
  }
  return [...out, p.at(-1)];
}
/** Union that rounds the inner corner over about k pixels. */
const melt = (a, b, k) => min(a, b) - ((max(k - abs(a - b), 0) / k) ** 2 * k) / 4;
/** Distance to a line whose thickness runs from r to s. */
const limb = (ax, ay, r, bx, by, s) => (x, y) => {
  const dx = bx - ax, dy = by - ay, t = max(0, min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
  return hypot(x - ax - dx * t, y - ay - dy * t) - r - (s - r) * t;
};
/** A palm with splayed fingers that end in round pads. */
function hand({ palm: [px, py, pr], wrist: [wx, wy, wr], fingers }) {
  const arm = limb(wx, wy, wr, px, py, pr);
  const parts = fingers.map(([deg, length, pad]) => {
    const a = (deg * PI) / 180, [tx, ty] = [px + cos(a) * length, py + sin(a) * length], stem = limb(px, py, 5, tx, ty, 3.2);
    return (x, y) => melt(stem(x, y), hypot(x - tx, y - ty) - pad, 4);
  });
  return (x, y) => parts.reduce((d, f) => melt(d, f(x, y), 3.5), arm(x, y));
}
/** The outline(s) where a field crosses zero. */
function outline(field, [w, h], least = 40) {
  const W = w + 1, H = h + 1;
  const d = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) d[y * W + x] = x && y && x < W - 1 && y < H - 1 ? field(x, y) : 9;
  const next = new Map(), pt = new Map();
  const key = (i, j) => {
    const k = i * 2 + (j === i + 1 ? 0 : 1);
    if (!pt.has(k)) {
      const t = d[i] / (d[i] - d[j]);
      pt.set(k, [(i % W) + (j === i + 1 ? t : 0), ((i / W) | 0) + (j === i + 1 ? 0 : t)]);
    }
    return k;
  };
  const table = { 1: "BL", 2: "RB", 3: "RL", 4: "TR", 5: "TLBR", 6: "TB", 7: "TL", 8: "LT", 9: "BT", 10: "LBRT", 11: "RT", 12: "LR", 13: "BR", 14: "LB" };
  for (let y = 0; y < H - 1; y++)
    for (let x = 0; x < W - 1; x++) {
      const i = y * W + x;
      const s = table[(d[i] < 0) * 8 + (d[i + 1] < 0) * 4 + (d[i + W + 1] < 0) * 2 + (d[i + W] < 0)];
      if (!s) continue;
      const e = { T: [i, i + 1], B: [i + W, i + W + 1], L: [i, i + W], R: [i + 1, i + W + 1] };
      for (let k = 0; k < s.length; k += 2) next.set(key(...e[s[k]]), key(...e[s[k + 1]]));
    }
  const out = [];
  while (next.size) {
    let k = next.keys().next().value;
    const loop = [];
    while (next.has(k)) {
      loop.push(pt.get(k));
      const n = next.get(k);
      next.delete(k);
      k = n;
    }
    const area = abs(loop.reduce((s, [ax, ay], i) => s + ax * loop[(i + 1) % loop.length][1] - loop[(i + 1) % loop.length][0] * ay, 0)) / 2;
    if (area > least) out.push(loop);
  }
  return out;
}

function simplify(p, eps) {
  if (p.length < 3) return p;
  const [ax, ay] = p[0], [bx, by] = p.at(-1);
  const dx = bx - ax, dy = by - ay, n = hypot(dx, dy);
  let far = 0, at = 0;
  for (let i = 1; i < p.length - 1; i++) {
    const [x, y] = p[i];
    const d = n < 1e-6 ? hypot(x - ax, y - ay) : abs(dy * (x - ax) - dx * (y - ay)) / n;
    if (d > far) [far, at] = [d, i];
  }
  return far <= eps ? [p[0], p.at(-1)] : [...simplify(p.slice(0, at + 1), eps).slice(0, -1), ...simplify(p.slice(at), eps)];
}
const num = (v) => String(Math.round(v * 10) / 10 + 0);
/** Smooth closed path through a loop. */
function smooth(loop, eps = 0.2) {
  let p = loop;
  if (eps) {
    // Cut at fixed heights and simplify piece by piece, so poses that share a body get the
    // very same path there and the figure does not twitch when they swap.
    let cuts = p.flatMap(([, y], i) => (Math.floor(y / 24) !== Math.floor(p[(i || p.length) - 1][1] / 24) ? [i] : []));
    if (cuts.length < 2) cuts = [0, p.length >> 1];
    p = cuts.flatMap((from, k) => {
      const to = cuts[k + 1] ?? cuts[0] + loop.length;
      return simplify(Array.from({ length: to - from + 1 }, (_, i) => loop[(from + i) % loop.length]), eps).slice(0, -1);
    });
  }
  const n = p.length;
  // Relative to the rounded last point: short numbers, and rounding never adds up.
  let [x, y] = p[0].map((v) => +num(v));
  let s = `M${x} ${y}`;
  const tan = (a, b, k) => {
    const m = hypot(b[0] - a[0], b[1] - a[1]) || 1;
    return [((b[0] - a[0]) / m) * k, ((b[1] - a[1]) / m) * k];
  };
  for (let i = 0; i < n; i++) {
    const [a, b, c, d] = [p[(i - 1 + n) % n], p[i], p[(i + 1) % n], p[(i + 2) % n]];
    const k = hypot(c[0] - b[0], c[1] - b[1]) / 3;
    const [t, u] = [tan(a, c, k), tan(b, d, k)];
    const [ex, ey] = c.map((v) => +num(v));
    s += `c${[b[0] + t[0] - x, b[1] + t[1] - y, c[0] - u[0] - x, c[1] - u[1] - y, ex - x, ey - y].map(num).join(" ")}`;
    [x, y] = [ex, ey];
  }
  return s.replaceAll(" -", "-") + "z";
}
/** Repeatable random numbers. */
function random(seed) {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---- Markings ----
/** Points along a curve at even distances, with the direction across it. */
function walk(pts, step) {
  const c = curve(pts, 80), out = [];
  let left = 0;
  for (let i = 1; i < c.length; i++) {
    const [a, b] = [c[i - 1], c[i]], l = hypot(b[0] - a[0], b[1] - a[1]);
    left -= l;
    if (left > 0) continue;
    left += step;
    out.push({ x: b[0], y: b[1], r: b[2], nx: -(b[1] - a[1]) / l, ny: (b[0] - a[0]) / l });
  }
  return out;
}
const across = (q, u, v = 0) => [q.x + q.nx * q.r * u + q.ny * v, q.y + q.ny * q.r * u - q.nx * v];
/** Saddles across the back; `lean` moves them off the middle (the back faces right). */
function bands(line, seed, lean, gap = 31) {
  const rnd = random(seed);
  return walk(line, 1).filter((_, i, a) => i % gap === gap >> 1 && i < a.length - 8).filter((q) => q.r > 5.5).map((q, i) => {
    // No two alike: size, tilt, sideways shift and where the drip hangs all vary.
    const t = min(8, q.r * 0.3) * (0.8 + rnd() * 0.4), e = () => (rnd() - 0.5) * t * 0.9, k = 0.5 + rnd() * 0.2;
    const mid = lean + (rnd() - 0.5) * 0.16, tilt = (rnd() - 0.5) * q.r * 0.3, drip = mid + (rnd() - 0.5) * 0.5, long = i % 3 === 1 ? 1.1 : 1.5 + rnd() * 0.9;
    const at = (u, v) => across(q, u, v + (u - mid) * tilt);
    return smooth([at(mid - k, e()), at(mid - k * 0.5, -t + e()), at(mid, -t * 0.7 + e()), at(mid + k * 0.6, -t + e()), at(mid + k, e()), at(mid + k * 0.75, t + e() * 0.5), at(drip + 0.13, t * 0.9), at(drip, t * long), at(drip - 0.13, t * 0.9), at(mid - k * 0.75, t + e() * 0.5)], 0);
  }).join("");
}
function stripe(line, seed, lean, from, to) {
  const rnd = random(seed), all = walk(line, 9), q = all.slice(Math.round(all.length * from), Math.round(all.length * to));
  const wide = (i) => 0.46 * Math.sqrt(sin((PI * (i + 0.35)) / (q.length - 0.3))) + (rnd() - 0.5) * 0.09;
  return smooth([...q.map((p, i) => across(p, lean + wide(i))), ...q.map((p, i) => across(p, lean - wide(i))).reverse()], 0);
}
function spots(field, [w, h], { seed, sizes, gap, wobble }, keepOut, shared) {
  const placed = [];
  // Low part first (all of it without `shared`), then the head around it.
  for (const [from, to, rnd] of shared ? [[shared, h, random(seed)], [0, shared, random(seed + 1)]] : [[0, h, random(seed)]]) for (const size of sizes)
    for (let i = 0; i < 5000; i++) {
      const x = rnd() * w, y = rnd() * h, v = rnd(), depth = -field(x, y);
      const r = size * (0.86 + 0.28 * v) * min(1, 0.4 + depth / 42);
      if (depth < max(3.5, r * 0.55) || keepOut.some(([a, b, c]) => hypot(x - a, y - b) < c + r) || y < from || y >= to) continue;
      // Which way the edge is, and how much the skin turns away there.
      const gx = field(x + 3, y) - field(x - 3, y), gy = field(x, y + 3) - field(x, y - 3);
      const edge = Math.atan2(gy, gx), turned = 0.5 + 0.5 * min(1, depth / 24);
      if (placed.every((q) => hypot(q.x - x, q.y - y) > q.r + r + gap)) placed.push({ x, y, r, edge, turned });
    }
  return placed.map(({ x, y, r, edge, turned }) => {
    const own = random(Math.round(x * 10) * 7919 + Math.round(y * 10)), n = wobble ? 9 : r < 3 ? 4 : 6, turn = own() * 2 * PI, long = 1 + own() * 0.28;
    return smooth(Array.from({ length: n }, (_, i) => {
      const a = (i / n) * 2 * PI, q = r * (1 - wobble * own()), u = cos(a) * q * long, v = sin(a) * q;
      const [a1, b1] = [u * cos(turn) - v * sin(turn), u * sin(turn) + v * cos(turn)];
      const out = (a1 * cos(edge) + b1 * sin(edge)) * (turned - 1);
      return [x + a1 + out * cos(edge), y + b1 + out * sin(edge)];
    }), 0);
  }).join("");
}

// ---- Putting a pose together ----
function build(name) {
  const pose = POSES[name];
  const { w, h, px } = readPng(path.join(ROOT, "assets/geckos", name, "day.png")), size = [w, h];
  const rgb = (i) => [px[3 * i], px[3 * i + 1], px[3 * i + 2]];
  const grid = (f) => Float32Array.from({ length: w * h }, (_, i) => f(i % w, (i / w) | 0, i));
  const core = grid((x, y, i) => min(px[3 * i], px[3 * i + 1]));
  const wall = core.map((v) => (v > 85 ? 1 : 0));
  for (const b of pose.bridges) for (const [x, y] of curve(b, 40)) for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) wall[(Math.round(y) + dy) * w + Math.round(x) + dx] = 1;
  const solid = figure(wall, w, h, pose);

  // Flat feet: read the art below the ankle from further down.
  const lift = (x, y) => {
    const f = pose.feet.find((q) => x >= q.x[0] && x < q.x[1] && y > q.y);
    return f ? f.y + (y - f.y) / f.flat : y;
  };
  for (const c of pose.cutouts) for (let i = 0; i < w * h; i++) if (within(c, i % w, (i / w) | 0)) solid[i] = 0;
  const soft = sampler(blur(solid, w, h, 1.5), w, h);
  const hands = pose.newHands.map((o) => ({ ...o, field: hand(o) }));
  const body = (x, y) => {
    let d = lift(x, y) > h - 2 ? 0.5 : 0.5 - soft(x, lift(x, y));
    for (const { cut: [a, b, r], field } of hands) {
      const near = hypot(x - a, y - b) - r;
      // The art's edge is only a few pixels soft: scale it to blend with real distances.
      if (near < 25) d = melt(max(d * 5, -near), field(x, y), 6) / 5;
    }
    return d;
  };
  const fine = (x, y) => pose.cutouts.some((c) => c.some(([a, b]) => hypot(x - a, y - b) < 9)) || pose.hands.some(([a, b, r]) => hypot(x - a, lift(x, y) - b) < r);
  const raw = outline(body, size).map((l) => iron(l, fine, 6));
  // A stretch to redraw belongs to the loop it starts on.
  const away = (l, [x, y]) => l.reduce((d, q) => min(d, hypot(q[0] - x, q[1] - y)), 1e9);
  const owner = pose.redraw.map((r) => raw.reduce((k, l, i) => (away(l, r[0]) < away(raw[k], r[0]) ? i : k), 0));
  const loops = raw.map((l, i) => iron(redraw(l, pose.redraw.filter((_, k) => owner[k] === i)), () => true, 0));
  const shape = loops.map((l) => smooth(l));

  const inside = distances(solid.map((v) => 1 - v), w, h), depth = sampler(inside, w, h);
  const onSkin = (x, y, i) => inside[i] > 3.5 && !pose.hands.some(([a, b, r]) => hypot(x - a, y - b) < r * 0.8);
  /** Outline of the art's pixels that pass a test. */
  const pick = (test, s, least) => {
    const f = sampler(blur(grid((x, y, i) => (test(x, y, i) ? 1 : 0)), w, h, s), w, h);
    return outline((x, y) => 0.5 - f(x, y), size, least).map((l) => smooth(l, 0.3)).join("");
  };
  const eyeFree = (x, y, more = 3) => pose.eyes.every(([a, b, r, q]) => hypot(x - a, y - b) > max(r, q) + more);
  const isRed = (i) => rgb(i)[0] > 100 && rgb(i)[0] > rgb(i)[1] * 1.35;
  const onHead = (x, y, i) => pose.head(x, y) && onSkin(x, y, i) && eyeFree(x, y) && !within(pose.mouthArea, x, y);
  const red = pick((x, y, i) => onSkin(x, y, i) && eyeFree(x, y) && isRed(i), 1.1, 22);
  const light = pick((x, y, i) => pose.head(x, y) && inside[i] > 4 && eyeFree(x, y, 1) && !within(pose.mouthArea, x, y) && core[i] > 80, 3, 60);
  const palms = pose.hands.map(([x, y, r]) => [x, y, r * 0.72]);
  const scatter = (o) => spots((x, y) => -depth(x, y), size, o, [...palms, ...pose.noSpots], pose.shared);
  const marks = (list, wide) => list.map((l) => smooth(ribbon(l, wide), 0)).join("");

  return {
    size,
    shape: shape.join(""),
    patterns: {
      dots: scatter({ seed: 11, sizes: [11.5, 8, 1.3], gap: 7, wobble: 0 }),
      leopard: scatter({ seed: 5, sizes: [12.5, 9], gap: 5.5, wobble: 0.22 }),
      bands: pose.drawBands ? pick((x, y, i) => onHead(x, y, i) && isRed(i), 1.1, 22) + bands(pose.spine, 3, 0, 33) + bands(pose.tail, 4, 0, 27) + pose.limbs.map((l, i) => bands(l, 20 + i, 0, 23)).join("") : red,
      stripe: stripe(pose.spine, 7, 0, 0.02, 0.99) + stripe(pose.tail, 8, 0, 0.04, 0.45) + stripe(pose.tail, 9, 0, 0.52, 0.97) + pose.limbs.slice(2).map((l, i) => stripe(l, 30 + i, 0, 0.2, 0.85)).join("") + marks(pose.stripes, 7),
    },
    light,
    // The round of the back or belly: a highlight a little towards the light (upper left).
    ridge: "M" + curve(pose.spine, 3).slice(2, -4).map(([x, y, r]) => `${num(x - r * 0.3)} ${num(y - r * 0.12)}`).join("L"),
    folds: pose.folds,
    lines: pose.lines,
    thin: pose.thin,
    dark: pose.dark,
    lid: pose.lid,
    crest: crest(loops[0], pose.crest, body),
    eyes: pose.eyes,
    cover: pose.cover,
    lash: pose.lash,
    farEye: pose.farEye,
    nostrils: pose.nostrils,
    mouth: pose.mouth,
    tongue: pose.tongue,
    ground: pose.ground,
  };
}
/** Replaces stretches of a loop by smooth curves; each starts and ends on the loop. */
function redraw(loop, stretches) {
  for (const line of stretches) {
    const near = ([x, y]) => loop.reduce((k, q, i) => (hypot(q[0] - x, q[1] - y) < hypot(loop[k][0] - x, loop[k][1] - y) ? i : k), 0);
    const n = loop.length, a = near(line[0]), b = near(line.at(-1)), ahead = (b - a + n) % n <= n / 2;
    const [from, to] = ahead ? [a, b] : [b, a];
    const drawn = curve([loop[a], ...line.slice(1, -1), loop[b]], 12);
    if (!ahead) drawn.reverse();
    // Even steps of about a pixel, like the rest of the loop.
    const steps = [drawn[0]];
    for (const q of drawn) while (hypot(q[0] - steps.at(-1)[0], q[1] - steps.at(-1)[1]) >= 0.8) {
      const [x, y] = steps.at(-1), l = hypot(q[0] - x, q[1] - y);
      steps.push([x + ((q[0] - x) / l) * 0.8, y + ((q[1] - y) / l) * 0.8]);
    }
    const keep = Array.from({ length: (from - to + n) % n }, (_, i) => loop[(to + i) % n]);
    loop = [...steps, ...keep];
  }
  return loop;
}
/** Irons the wobbles out of an outline: gently where `fine`, by `more` elsewhere. */
function iron(loop, fine, more) {
  const n = loop.length;
  // Eased from one to the other, or the outline would jump where a hand begins.
  const strength = loop.map(([x, y]) => (fine(x, y) ? 0 : 1)), wide = 14;
  const eased = strength.map((_, i) => { let v = 1; for (let k = -wide; k <= wide; k++) v = min(v, max(strength[(i + k + n) % n], abs(k) / wide)); return v; });
  return loop.map((_, i) => {
    const s = 1.6 + more * eased[i], sum = [0, 0, 0];
    for (let k = -Math.ceil(2.5 * s); k <= 2.5 * s; k++) {
      const g = Math.exp((-k * k) / (2 * s * s)), p = loop[(i + k + 3 * n) % n];
      sum[0] += g * p[0]; sum[1] += g * p[1]; sum[2] += g;
    }
    return [sum[0] / sum[2], sum[1] / sum[2]];
  });
}
/** A tapered stroke as a closed loop. */
function ribbon(line, wide) {
  const c = curve(line, 4), n = c.length;
  const side = (s) => c.map(([x, y], i) => {
    const [a, b] = [c[max(0, i - 1)], c[min(n - 1, i + 1)]], m = hypot(b[0] - a[0], b[1] - a[1]) || 1;
    const w = wide * (0.15 + 0.85 * sin((PI * (i + 0.4)) / n)) * s;
    return [x - ((b[1] - a[1]) / m) * w, y + ((b[0] - a[0]) / m) * w];
  });
  return [...side(1), ...side(-1).reverse()];
}
/** Hairs standing on the outline, from the first to the second and third to fourth point. */
function crest(loop, [a, b, c, d], field) {
  const n = loop.length, near = (p) => loop.reduce((k, q, i) => (hypot(q[0] - p[0], q[1] - p[1]) < hypot(loop[k][0] - p[0], loop[k][1] - p[1]) ? i : k), 0);
  let out = "";
  for (const [p, q] of [[a, b], [c, d]]) {
    const i = near(p), f = (near(q) - i + n) % n, dir = f <= n - f ? 1 : -1;
    let left = 0, k = 0;
    for (let s = 0; s <= min(f, n - f); s++) {
      const [x, y] = loop[(i + s * dir + n) % n], [u, v] = loop[(i + (s + 1) * dir + n) % n];
      left -= hypot(u - x, v - y);
      if (left > 0) continue;
      left = 5.6;
      const gx = field(x + 2, y) - field(x - 2, y), gy = field(x, y + 2) - field(x, y - 2), m = hypot(gx, gy) || 1, l = [11, 9, 12, 10][k++ % 4];
      const [nx, ny] = [gx / m, gy / m];
      out += `M${num(x)} ${num(y)}Q${num(x + nx * l * 0.5)} ${num(y + ny * l * 0.5 - 1.4)} ${num(x + nx * l)} ${num(y + ny * l)}`;
    }
  }
  return out;
}

/** Room around a figure for its glow. */
const GLOW = 26;
/** The box a figure fills, crest and glow included: left, top, right, bottom. Path points are close enough to its edge. */
function bounds({ shape, crest }) {
  const xs = [], ys = [];
  for (const d of [shape, crest]) {
    let x = 0, y = 0;
    for (const [, cmd, args] of d.matchAll(/([a-zA-Z])([^a-zA-Z]*)/g)) {
      if (cmd === "z") continue;
      const [u, v] = args.match(/-?\d*\.?\d+/g).map(Number).slice(-2);
      [x, y] = cmd === "c" ? [x + u, y + v] : [u, v];
      xs.push(x), ys.push(y);
    }
  }
  return [min(...xs) - GLOW, min(...ys) - GLOW, max(...xs) + GLOW, max(...ys) + GLOW].map(Math.round);
}
/** These swap in place, so they share one frame. */
const UPRIGHT = ["listening", "singing", "streak"];

// One thread per pose.
if (!isMainThread) parentPort.postMessage(build(workerData));
else {
  const draw = (name) => new Promise((done, fail) => new Worker(new URL(import.meta.url), { workerData: name }).once("message", (a) => done([name, a])).once("error", fail));
  const art = Object.fromEntries(await Promise.all(Object.keys(POSES).map(draw)));
  const boxes = Object.fromEntries(Object.entries(art).map(([name, a]) => [name, bounds(a)]));
  const upright = UPRIGHT.map((name) => boxes[name]).reduce((a, b) => a.map((v, i) => (i < 2 ? min : max)(v, b[i])));
  for (const [name, a] of Object.entries(art)) {
    const [x0, y0, x1, y1] = UPRIGHT.includes(name) ? upright : boxes[name];
    a.view = [x0, y0, x1 - x0, y1 - y0];
    writeFileSync(path.join(OUT, `${name}.ts`), `// Generated by scripts/draw-geckos.mjs. Do not edit.\nimport type { GeckoArt } from "../svg.ts";\n\nexport const art: GeckoArt = ${JSON.stringify(a, null, 1)};\n`);
  }
  for (const [name, a] of Object.entries(art)) console.log(name, `${(JSON.stringify(a).length / 1024).toFixed(0)} KB`);
}
