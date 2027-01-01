/**
 * Updates: what the game shows and when something is downloaded or installed.
 *
 *   off       nothing is asked, nothing installed
 *   notify    "Update available" with a link to the releases page
 *   auto      the new version is downloaded in the background, never while somebody sings (a
 *             running download is stopped then and started again afterwards), and installed
 *             when the game quits, or at once with "Restart"
 *
 * Packages that cannot replace themselves (.deb, a dev build) have no installer: auto is notify
 * there. Any failed download ends in "Update available" as well, until the next start.
 *
 * No Electron imports: the downloading and installing is behind `Installer`
 * (update-install.ts), so this is unit-tested with plain Node (shell/test/updates.test.ts).
 */
import type { UpdateInfo } from "./update-check.js";

export type UpdateMode = "auto" | "notify" | "off";
export const UPDATE_MODES: readonly UpdateMode[] = ["auto", "notify", "off"];

export interface UpdateState {
  state: "available" | "downloading" | "ready";
  /** The new version. */
  latest: string;
  /** Downloaded so far, 0–100 (state "downloading"). */
  percent?: number;
}

export interface Installer {
  /** Downloads and verifies `version`; rejects on any failure and when `signal` aborts. */
  download(version: string, signal: AbortSignal, onPercent: (percent: number) => void): Promise<void>;
  /** Puts the downloaded version in place, as the last thing before the game exits. */
  install(restart: boolean): Promise<void>;
}

export interface UpdatesOptions {
  /** The newer release, or null (update-check.ts); asked once per run, and only when wanted. */
  check(): Promise<UpdateInfo | null>;
  installer: Installer | null;
  onChange(state: UpdateState | null): void;
  log?(message: string): void;
}

export class Updates {
  private mode: UpdateMode = "off";
  private singing = false;
  private checked: Promise<void> | null = null;
  private latest: string | null = null;
  private running: AbortController | null = null;
  private percent = 0;
  private ready = false;
  private failed = false;

  private readonly opts: UpdatesOptions;

  constructor(opts: UpdatesOptions) {
    this.opts = opts;
  }

  get state(): UpdateState | null {
    if (this.mode === "off" || !this.latest) return null;
    if (this.mode === "auto" && this.ready) return { state: "ready", latest: this.latest };
    if (this.mode === "auto" && this.running) return { state: "downloading", latest: this.latest, percent: this.percent };
    return { state: "available", latest: this.latest };
  }

  /** The setting, at start and after every change; reports the state again. */
  async setMode(mode: UpdateMode): Promise<void> {
    this.mode = mode;
    if (mode !== "off") {
      await (this.checked ??= this.opts.check().then((u) => void (this.latest = u?.latest ?? null)));
    }
    this.step();
    this.opts.onChange(this.state);
  }

  /** While somebody sings nothing is downloaded: the network belongs to the phones. */
  setSinging(singing: boolean): void {
    this.singing = singing;
    this.step();
  }

  /** True if quitting now installs the update. */
  get installsOnQuit(): boolean {
    return this.state?.state === "ready";
  }

  /** Called when the game quits, after the server has stopped. Never throws. */
  async installOnQuit(restart: boolean): Promise<void> {
    if (!this.installsOnQuit) return;
    try {
      await this.opts.installer!.install(restart);
    } catch (e) {
      this.opts.log?.(`installing ${this.latest} failed: ${String(e)}`);
    }
  }

  /** Starts or stops the download, whichever the mode and the singing ask for. */
  private step(): void {
    const { installer } = this.opts;
    const wanted = this.mode === "auto" && !this.singing;
    if (!wanted) {
      this.running?.abort();
      return;
    }
    if (!installer || !this.latest || this.running || this.ready || this.failed) return;
    const abort = new AbortController();
    this.running = abort;
    this.percent = 0;
    installer
      .download(this.latest, abort.signal, (p) => {
        const percent = Math.min(100, Math.max(0, Math.floor(p)));
        if (abort.signal.aborted || percent === this.percent) return;
        this.percent = percent;
        this.opts.onChange(this.state);
      })
      .then(
        () => void (this.ready = true),
        (e: unknown) => {
          if (abort.signal.aborted) return;
          this.failed = true;
          this.opts.log?.(`downloading ${this.latest} failed: ${String(e)}`);
        },
      )
      .finally(() => {
        this.running = null;
        // Stopped for a song that is over by now: start again.
        this.step();
        this.opts.onChange(this.state);
      });
  }
}
