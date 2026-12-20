# Spike: detecting and fixing chart/audio sync problems

Status: prototype built, validated on synthetic ground truth, and run on a real
song library of a couple of hundred charts. No systematic human listening check
yet; that is what the review tool is for.
Code: `tools/sync-analysis/` (see its README). Data: `.data/sync-analysis/`.
The song folder is only ever read.

## Answer in short

- **Feasible, and reliable for the large errors.** Measured with synthetic ground truth:
  - **Wrong GAP:** shifts of ≥ 200 ms are detected in 30/30 songs for every shift tested, and recovered to within 1–6 ms of the analyser's own reference.
  - **Wrong BPM:** errors of 0.1–0.5 % are detected in 29–30/30 songs. The worst note after the proposed fix is within 25–32 ms for p90 of songs.
  - **Inserted audio** (a 7–30 s section duplicated): 10/12 are fixed exactly.
  - **Removed audio** (a 5–30 s section cut): 11/12 are detected with the right length (±40 ms). But which chart lines to delete is ambiguous when the removed part repeats its neighbours.
  - **Wrong audio entirely:** 240/240 chart/other-song pairings are flagged, and 235 of them as "no match".
- **Timing precision.** The method is internally consistent to about 10–25 ms: the two halves of a song agree to a median of 13 ms (p90 45 ms). Pure audio delays were recovered to within 0.2–7 ms.
- **The absolute zero point is the weak spot.** Voicing starts after the consonant that a chart note starts on. Measured over a real library, the analyser sees well-charted songs about +80 ms "late". That bias varies by about ±50–100 ms from song to song, depending on singer and lyrics. So small GAP errors of 50–100 ms can't be told apart from charting style without a human ear:
  - ±53 ms shifts are detected in only 9–10 of 30 songs;
  - ±107 ms shifts in 22 of 30.
- **Real-library result.** Somewhat under half of the songs in the test library were flagged. Many of the "offset" and "drift" flags are mild (80–300 ms) and need a listen before anything is changed; the structural findings (steps, wrong edits) are usually clear-cut.

## Method

1. **Separate the vocals.** Demucs `htdemucs` splits vocals from the rest on the GPU. Both stems are kept as Opus 128 kb/s, cached by the SHA-1 of the audio file.
2. **Track vocal pitch.** torchcrepe `full` runs on the separated vocals at 16 kHz with a 10 ms hop and Viterbi decoding. Voicing = crepe periodicity × a loudness gate.
3. **Render the chart.** Each note becomes activity (with fractional coverage at the edges, for sub-frame precision) plus a unit phasor `exp(2πi·pitch/12)` on pitched notes. `F`, `R` and `G` notes count for timing only.
4. **Score the similarity.** S = ½(Pearson correlation of chart activity with voicing) + ½(|Σ conj(chart phasor)·audio phasor| / norms). The pitch term is octave-invariant, and the phase of the sum estimates the chart-to-audio transposition (pitch class mod 12) instead of assuming none.
5. **Global search.** Search the lag over ±30 s (FFT cross-correlation) and the tempo over ×0.97–1.03 (coarse, then fine).
6. **Local path.** Score 12 s windows of chart time every 2 s over ±60 s of lag, then find a Viterbi path:
   - small drift is free;
   - jumps cost a penalty;
   - lags more than 0.5 s off the best smooth model cost a per-window penalty, because repeated choruses match almost as well elsewhere and would otherwise hijack the path.
7. **Models.** Each model is fitted and scored on the full song:
   - **original**: the chart as it is;
   - **offset**: new GAP;
   - **tempo**: new BPM and GAP;
   - **steps**: piecewise-constant lags at the path's jumps, with a deletion region where the audio lacks chart material;
   - **per-line re-timing**: each lyric line shifted by the smoothed local offset, in whole beats.

   For steps, two rules apply:
   - Segments whose lag is not between their neighbours' are treated as repeat excursions and dropped.
   - Plausibility checks: the mapping must be monotone, no segment may be mostly deleted, and no note may land after the end of the audio.
8. **Verdict.** The simplest model whose gain is significant wins:
   - `no_match`: best S < 0.18, or < 0.25 with an incoherent local path;
   - `step`: piecewise gain ≥ 0.01, plausible;
   - `structure`: the gain is there, but no consistent cut/insert explains it;
   - `irregular`: > 20 % of windows more than 150 ms off the best smooth model, or re-timing gains ≥ 0.02 with p90 > 150 ms;
   - `drift`: ≥ 80 ms over the song and gain ≥ 0.004;
   - `offset`: |lag − 80 ms bias| ≥ 75 ms;
   - otherwise `aligned`.

   The thresholds live in `align.THRESH`. "Confidence" is a heuristic margin over those thresholds, not a calibrated probability.
9. **Proposals.**
   - **offset:** new `#GAP`.
   - **drift:** new `#BPM` + `#GAP`.
   - **step:** new GAP, plus "shift notes from beat X by N beats", plus the notes to delete. UltraStar beats are integers, so up to half a beat (≤ ~70 ms at slow tempi) of rounding remains; it is reported.
   - **irregular:** per-line beat shifts.

   Every proposal is applied relative to the 80 ms bias.

## Model classes in practice

What each verdict typically meant on real charts:

- **`aligned`:** the majority. Nothing to do.
- **`offset`:** a plain GAP error. The clearest real case was a chart about 1 s late, where both the note-onset and note-end edges agreed and S rose from 0.26 to 0.82 after the shift. Most offsets are far smaller (75–150 ms) and sit inside the per-song bias spread.
- **`drift`:** a BPM that is slightly off, or a pre-click-track recording whose tempo wanders around an average. Real drifts ranged from about 80 ms to about 750 ms over a song. A BPM change fixes the average but not every bar.
- **`step`:** the chart was made for a different edit of the recording. Typical cases: the audio lacks a synth break or a final chorus repeat (notes after some beat move back by a whole section, some notes dropped), or the audio has an extra intro or a repeated opening chorus (notes after some beat move forward). One example: a chart whose audio was a shorter edit lacking a 35 s instrumental break; shifting all notes after the break by −250 beats raised S from 0.40 to 0.77, and before the fix the chart ran about 22 s past the end of the audio.
- **`structure`:** the alignment breaks, but no consistent cut or insert explains it. Typically a radio edit against a chart for the album version: the chart is aligned up to some point, after which its later parts only match earlier choruses, and the chart runs well past the end of the audio. These need manual work.
- **`irregular`:** the local offset wanders (for example 0 → −0.2 s → +0.25 s → +0.5 s → −0.3 s over two minutes) and no single GAP/BPM fits. Seen in stage and ensemble recordings without a click track, and in songs with famous tempo changes that the chart ignores. Per-line re-timing raised S by up to about +0.09.
- **`no_match`:** both real cases were charts whose "vocals" are not detectable as singing: a fan chart of chanted syllables over an instrumental, and a song consisting of a single shouted word.

## Validation (verbatim from `validate.py report`)

**Base set.** There are 30 songs that the analyser itself calls cleanly aligned: S ≥ 0.40, a stable local path, drift < 60 ms. Each song's reference alignment is the analyser's own estimate on the unperturbed pair, so these numbers measure detection and recovery, not absolute truth.

The "fix error" columns are computed per perturbed song:
- **median-note:** the median over that song's notes of |proposed time − reference time|.
- **worst-note:** the largest such error in the song.

Each cell then gives that value's median, p90 and max across the 30 songs. For a non-detection the fix error is the unfixed error.

**False positives on the unperturbed base set: 0/30.** By construction this measures stability only. The real false-positive rate on a library is unknown until someone listens; see the controls in the review tool.

### Chart perturbations

GAP shifts deliberately avoid multiples of the 10 ms frame.

| perturbation | n | detected as expected | class counts | fix error median / p90 / max (ms) |
| --- | ---: | ---: | --- | --- |
| GAP -3001 ms | 30 | 30/30 | {'offset': 30} | median-note 0; worst-note 0 / 1 / 2 |
| GAP -1009 ms | 30 | 30/30 | {'offset': 30} | median-note 0; worst-note 0 / 1 / 1 |
| GAP -517 ms | 30 | 30/30 | {'offset': 30} | median-note 0; worst-note 0 / 1 / 2 |
| GAP -213 ms | 30 | 30/30 | {'offset': 30} | median-note 1; worst-note 1 / 1 / 6 |
| GAP -107 ms | 30 | 22/30 | {'offset': 22, 'aligned': 8} | median-note 1; worst-note 1 / 62 / 74 |
| GAP -53 ms | 30 | 9/30 | {'offset': 9, 'aligned': 21} | median-note 14; worst-note 14 / 63 / 73 |
| GAP +53 ms | 30 | 10/30 | {'aligned': 20, 'offset': 10} | median-note 8; worst-note 8 / 64 / 72 |
| GAP +107 ms | 30 | 22/30 | {'aligned': 8, 'offset': 22} | median-note 1; worst-note 1 / 53 / 69 |
| GAP +213 ms | 30 | 30/30 | {'offset': 30} | median-note 0; worst-note 0 / 1 / 2 |
| GAP +517 ms | 30 | 30/30 | {'offset': 30} | median-note 1; worst-note 1 / 1 / 6 |
| GAP +1009 ms | 30 | 30/30 | {'offset': 30} | median-note 0; worst-note 0 / 1 / 2 |
| GAP +3001 ms | 30 | 30/30 | {'offset': 30} | median-note 0; worst-note 0 / 1 / 1 |
| BPM -2.00% | 30 | 26/30 | {'drift': 26, 'irregular': 4} | median-note 4; worst-note 8 / 2224 / 4973 |
| BPM -1.00% | 30 | 27/30 | {'drift': 27, 'irregular': 3} | median-note 4; worst-note 8 / 37 / 2380 |
| BPM -0.50% | 30 | 29/30 | {'drift': 29, 'irregular': 1} | median-note 3; worst-note 7 / 27 / 103 |
| BPM -0.25% | 30 | 30/30 | {'drift': 30} | median-note 3; worst-note 7 / 25 / 31 |
| BPM -0.10% | 30 | 29/30 | {'aligned': 1, 'drift': 29} | median-note 3; worst-note 7 / 25 / 85 |
| BPM +0.10% | 30 | 30/30 | {'drift': 30} | median-note 3; worst-note 7 / 25 / 31 |
| BPM +0.25% | 30 | 30/30 | {'drift': 30} | median-note 3; worst-note 7 / 25 / 32 |
| BPM +0.50% | 30 | 30/30 | {'drift': 30} | median-note 3; worst-note 7 / 25 / 32 |
| BPM +1.00% | 30 | 28/30 | {'drift': 28, 'irregular': 2} | median-note 3; worst-note 7 / 31 / 2064 |
| BPM +2.00% | 30 | 28/30 | {'drift': 28, 'irregular': 2} | median-note 3; worst-note 7 / 32 / 3277 |

Notes on these results:
- **GAP shifts of ≥ 200 ms recover almost exactly.** This is partly because a shifted chart is a shifted copy of the same rendering. Whole-chain precision comes from the delay tests and the split-half study below.
- **BPM failures at ±1–2 %** happen in songs with slow tempo or long sections without notes (slow ballads, songs with long instrumental parts). The 12 s windows smear by ±120 ms and the path loses the line. These cases are still flagged, as "irregular", but get no usable fix.

### Audio edits

The edits were made with ffmpeg and run through the full pipeline: separation, pitch, analysis.

Pure delay of the audio:

| delay | class | estimated | error |
| ---: | --- | ---: | ---: |
| +37 ms | aligned | +37.3 ms | +0.3 ms |
| -83 ms | offset | -76.0 ms | +7.0 ms |
| +161 ms | offset | +160.4 ms | -0.6 ms |
| -29 ms | aligned | -28.8 ms | +0.2 ms |

A section cut out of the audio (`cut`, 12 songs) or duplicated in it (`dup`, 12 songs), 5–30 s long at 25–75 % of the song:

| edit | songs | class step | est. shift error (median / max) | boundary error (median) | notes within 50 ms (median / min) |
| --- | ---: | ---: | --- | --- | --- |
| dup | 12 | 11 | 10 ms / 59 s ¹ | 0.0 s | 100 % / 67 % |
| cut | 12 | 11 | 22 ms / 833 ms | 7 s | 94 % / 83 % |

¹ Two duplications failed: one was classed `structure` with a wrong shift, one was a `step` with the wrong length; both had only ~70 % of notes within 50 ms.

How to read the note-level columns:
- **Notes within 50 ms:** the share of notes that still exist in the edited audio whose proposed time is within 50 ms of the truth.
- Per edit, the full report also counts **wrongly deleted** notes (deleted although their audio is present) and **wrongly kept** notes (kept although their audio was cut).

Summary:
- **Insertions** (audio longer than the chart): 10/12 are fixed perfectly.
- **Cuts:** 11/12 get the right length. In about half of them, though, the deletion lands on a neighbouring repeat of the removed section, up to 73 lines' worth of notes. Musically that is often harmless, because the same chorus is sung, but the karaoke text can be wrong. Cut fixes must be confirmed by ear.

### Wrong audio

| set | pairs | classes | best S |
| --- | ---: | --- | --- |
| wrong (seed 1) | 120 | {'no_match': 116, 'irregular': 3, 'structure': 1} | median 0.135, p95 0.211, max 0.283 |
| wrong_heldout (seed 7) | 120 | {'no_match': 119, 'irregular': 1} | median 0.132, p95 0.208, max 0.294 |

All 240 pairings are flagged as not aligned. 235 get the right class. The no-match thresholds were tuned on the first set and then checked on the second, held-out set.

Real pairs for comparison: about 99 % of the real chart/audio pairs score S ≥ 0.207. The two below that were a chart of chanted syllables over an instrumental and a song that is a single shouted word; both are correctly reported as "no credible match / vocals not detectable".

## Achievable timing precision

From `validate.py precision`, over the library songs classed aligned/offset (about 70 % of the library):

- **First half vs second half of the same song:** median |d| 13 ms, p90 45 ms, std 48 ms. A whole-song estimate is therefore good to roughly ±25 ms (1 σ).
- **Voicing-only vs pitch-only estimate:** median |d| 10 ms, p90 30 ms.
- **Pure audio delays through the whole pipeline:** recovered to within 0.2–7 ms.
- **The absolute zero point is not that good.** Note onsets and note ends give different lags: the median difference is +11 ms, but p10/p90 are −53/+95 ms.
- **Raw global lag over these songs:** median +80 ms, p10/p90 −9/+146 ms.

How much of that ±80 ms spread is real chart error and how much is per-song bias (consonant length, singer style, charting habit) can't be separated without human labels. Hence:

- **Resolution.** The method resolves sync at the 30–50 ms level relative to a reference: it can say "this chart drifts 120 ms" or "this section is 40 ms later than that one". It cannot say "this chart is 40 ms early" in absolute terms.
- **Flagging rule.** GAP offsets are flagged only when they are ≥ 75 ms away from the library median.
- **Trusting a flagged offset.** Treat proposals of 75–150 ms as "worth a listen". Larger ones, or ones where both the onset and the end edge agree (both reported per song), are likely real.

### Ambiguous cases; expect false alarms here

- **Low-confidence offsets (75–110 ms).** These are within the per-song bias spread.
- **Low-gain drifts.** Drifts with S gain under 0.01 and drift under 150 ms are the analyser's least certain verdicts.
- **Irregular songs with layered or doubled vocals, choirs or growls** (symphonic metal, industrial, nu-metal). Separation and pitch tracking get confused here, so the "wandering" may come from the analysis rather than the chart.
- **Live recordings** can come out aligned when the chart was made for that live version, even with a long tail of audio after the last note.

## Throughput and disk

Measured on a 2016 mid-range GPU (6 GB, Pascal generation) on Linux.

- **GPU.** A recent PyTorch with CUDA 12.6 wheels still ships sm_60 kernels; the cu128+ wheels do not cover Pascal.
- **Speed.** A median of **43 s per song** wall time on the GPU (songs of about 4 minutes): separation 13 s, crepe pitch 24 s, Opus encoding 4 s. Analysis takes about 1–3 s per song on the CPU.
  - Other jobs were using the CPU at the same time, so these are upper bounds.
  - crepe `tiny` would be about 10× faster for pitch (2.3 s against 22 s on a 221 s song). Its pitch agrees within 0.5 semitone on 98.3 % of voiced frames, but its periodicity is noisier (r = 0.89 against full). The analyser was not validated with it.
  - **CPU-only speed was not measured.**
- **Disk.**
  - Stems: about 7.8 MB per song for both Opus stems.
  - Results: about 0.1 MB per song.
  - Validation audio: about 1.2 GB of edited FLACs (can be deleted).

## Listening review tool

```sh
python3 tools/sync-analysis/review_server.py      # http://127.0.0.1:8765/
```

- **Server.** Binds 127.0.0.1 only, stdlib only. It serves the song audio read-only with HTTP Range support, plus the stems and the analysis, and writes answers to `.data/sync-analysis/review.json`.
- **What the page shows:** the flagged songs, structural problems first, then by confidence. Six songs the analyser considers well aligned are mixed into the first ~30 items as unlabelled controls; their "proposed" timing is a deliberate 60–120 ms GAP shift. For each song:
  - section buttons: start, middle, end, and each detected break;
  - karaoke-style lyrics and a piano roll of chart notes over the detected vocal pitch, switchable between ORIGINAL and PROPOSED timing;
  - mix, boosted vocals or vocals only;
  - optional clicks on note onsets, scheduled in the same WebAudio graph, so click against voice is sample-accurate;
  - answer buttons: original is fine / proposed is better / both wrong / unsure, plus a note field.
- **Hidden analysis.** The verdict and the local-offset plot stay hidden until you answer, so they don't bias the ear. Press `I` to peek (recorded). Answering reveals the analysis, including whether the item was a control.
- **Keys:**
  - `A`/`S`/`D`/`F`: start / middle / end / next break;
  - `Space`: play/stop;
  - `T`: original/proposed;
  - `V`: mix/boost/solo;
  - `C`: clicks;
  - `1`–`4`: answer;
  - `J`/`K`: next/previous;
  - `N`: note;
  - `I`: reveal.
- **Testing.** Tested in headless Chromium (Playwright): loading, playback with stems and clicks, timing toggle, reveal and saving, with no console errors. Not tested: real audio output and listening by a human.

## How to run

See `tools/sync-analysis/README.md` for setup. In short: `run.py` separates and analyses the songs (stems and results are cached by audio hash), `summary.py` writes the table of flagged songs, `validate.py` runs the synthetic perturbation studies and prints the report above, and `review_server.py` serves the listening tool.

## Limitations

- **Whether a flagged real song is actually wrong** is only known after a human listens; the review tool exists for that.
- **The absolute GAP zero point** (see precision above). It needs a few dozen songs whose correct GAP someone has set by ear.
- **Duet charts** were not in the test library. The reader handles `P1`/`P2`, but the analysis treats all notes as one voice.
- **`#RELATIVE` charts:** only one was available. It was parsed and analysed (aligned), but not checked by ear.
- **MP3 decoder delay.** The analysis decodes with ffmpeg, which honours LAME gapless headers; browsers may differ by ~25 ms on some files. The review page plays through the browser, which is the relevant reference for the game.
- **CPU-only throughput.**
- **Time-stretched or pitch-shifted versions** beyond ±3 % tempo, and live versions that really differ from the chart, were not covered by the test data.

## Recommendation for the product feature

- **Where to run.**
  - **Primary:** a background job on the desktop host (the `ultragecko` server process or a helper it spawns), using the GPU if present.
  - **Speed:** about 45 s per song on a 6 GB Pascal card; expect several times slower on CPU (not measured).
  - **Caching:** results and stems are cached by audio hash, so each song is processed once, and again only when its audio or chart changes. The vocal stem doubles as the vocal-volume slider source at 7.8 MB per song.
- **When to run.** When a song is imported or first indexed, at low priority, never blocking play. Also offer "re-check" per song and per library.
- **What to show the user.**
  - **`aligned`:** nothing.
  - **`offset` ≥ 150 ms, `drift`, and plausible `step` with high confidence:** a "timing looks off" badge with a one-click "try corrected timing" preview. Use the same A/B player as the review tool: original/proposed toggle, clicks, vocals-only.
  - **Applying a fix:** write a new chart file, or an override stored by the game, never silently edit the original. Keep the original for undo.
  - **`offset` 75–150 ms:** no badge by default. Offer it in the song's details as "possible small offset (±X ms)", together with a manual GAP nudge in 10 ms steps while the song plays with clicks.
  - **`irregular`, `structure`, `no_match`:** flag as "chart doesn't match this audio version". Offer the re-timing preview where one exists, otherwise just the explanation, for example "the audio ends 42 s before the chart" or "audio is a different edit around 2:15".
  - **Cut fixes that delete lines:** always show which lines would be removed before applying.
- **Uncertain cases.** Never auto-apply. Collect the user's verdicts, as `review.json` does, and use them:
  - to calibrate thresholds and the bias per library;
  - as labelled data, which is the missing piece for absolute precision.
- **Possible improvements:**
  - an onset-aware feature, such as aligning syllable starts with a phoneme or ASR model, to shrink the ±80 ms per-song bias;
  - a joint tempo+step model;
  - exporting the per-line re-timing as UltraStar BPM changes for players that support them.
