// "Something's wrong with this song": a reason and a few words for the host, who finds the
// song in the game's library overview.
import { FLAG_NOTE_MAX, FLAG_REASONS, songLine, type FlagReason, type Tagged } from "@ultragecko/pitch/queue.ts";
import { guestApi, GuestApiError } from "./api.ts";
import { h } from "./dom.ts";
import { askName, closeSheet, openSheet, toast } from "./sheet.ts";

export function flagButton(song: { id: string } & Tagged): HTMLButtonElement {
  return h("button", { type: "button", class: "link flag-link", onclick: () => void flagSong(song) }, "Something wrong with this song?");
}

async function flagSong(song: { id: string } & Tagged): Promise<void> {
  const name = await askName(false, "The host sees who flagged the song.");
  if (!name) return;
  const choices: [FlagReason | "", string][] = [...FLAG_REASONS.map(([r, label]): [FlagReason, string] => [r, label]), ["", "Something else"]];
  const note = h("input", { id: "flag-note", maxlength: FLAG_NOTE_MAX, autocomplete: "off", placeholder: "Note (optional)", "aria-label": "Note", enterkeyhint: "send" });
  const send = h("button", { type: "submit", class: "primary" }, "Send");
  const form = h(
    "form",
    "name-form flag-form",
    h("h2", "sheet-title", "What is wrong?"),
    h("p", "sheet-text", songLine(song)),
    h(
      "div",
      { class: "flag-reasons", role: "radiogroup", "aria-label": "What is wrong?" },
      choices.map(([value, label]) => h("label", "flag-reason", h("input", { type: "radio", name: "reason", value, checked: value === "" }), h("span", {}, label))),
    ),
    note,
    send,
    h("button", { type: "button", class: "secondary", "data-close": "" }, "Cancel"),
  );
  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    send.disabled = true;
    const reason = (form.querySelector<HTMLInputElement>("input[name=reason]:checked")?.value || null) as FlagReason | null;
    guestApi
      .flag(song.id, reason, note.value, name)
      .then(() => {
        closeSheet();
        toast("Thanks! The host can see it in the game.");
      })
      .catch((e: unknown) => {
        send.disabled = false;
        const msg = e instanceof GuestApiError ? e.message : "No connection to the game. Try again.";
        toast(msg.charAt(0).toUpperCase() + msg.slice(1), "error");
      });
  });
  openSheet(form);
}
