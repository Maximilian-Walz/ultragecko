/** Loads the scoring wasm (@ultragecko/game-wasm) once. */
import init, { GameSong } from "@ultragecko/game-wasm";

let ready: Promise<unknown> | null = null;

export function gameReady(): Promise<unknown> {
  ready ??= init();
  return ready;
}

/** Parses a song's .txt for scoring (same parser as the server's chart). */
export async function loadGameSong(txtUrl: string, signal?: AbortSignal): Promise<GameSong> {
  const [res] = await Promise.all([fetch(txtUrl, { signal }), gameReady()]);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${txtUrl}`);
  return GameSong.parse(new Uint8Array(await res.arrayBuffer()));
}
