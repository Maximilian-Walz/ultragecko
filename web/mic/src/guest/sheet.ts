// Bottom sheet (song details, name prompt) and toast.
import { guestName, NAME_MAX, setGuestName } from "../identity.ts";
import { h } from "./dom.ts";

const sheet = document.getElementById("sheet")!;
const body = document.getElementById("sheet-body")!;
let onClose: (() => void) | null = null;

export function openSheet(content: HTMLElement, closed?: () => void): void {
  onClose?.();
  onClose = closed ?? null;
  body.replaceChildren(content);
  sheet.hidden = false;
  document.body.classList.add("sheet-open");
}

export function closeSheet(): void {
  if (sheet.hidden) return;
  sheet.hidden = true;
  document.body.classList.remove("sheet-open");
  body.replaceChildren();
  const fn = onClose;
  onClose = null;
  fn?.();
}

export function sheetOpen(): boolean {
  return !sheet.hidden;
}

sheet.addEventListener("click", (e) => {
  if ((e.target as HTMLElement).closest("[data-close]")) closeSheet();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeSheet();
});

/**
 * The guest's name, asking for it in the sheet if none is stored yet. Resolves null when
 * the guest closes the sheet. `force` asks even if a name is known (to change it).
 */
export function askName(force = false, why = "So everyone knows who picked the song."): Promise<string | null> {
  const known = guestName();
  if (known && !force) return Promise.resolve(known);
  return new Promise((resolve) => {
    let done = false;
    const input = h("input", {
      id: "guest-name",
      maxlength: NAME_MAX,
      autocomplete: "nickname",
      placeholder: "Your name",
      enterkeyhint: "done",
    });
    input.value = known;
    const save = h("button", { type: "submit", class: "primary" }, "Save");
    const form = h(
      "form",
      "name-form",
      h("h2", "sheet-title", known ? "Change your name" : "What's your name?"),
      h("p", "sheet-text", why),
      input,
      save,
      h("button", { type: "button", class: "secondary", "data-close": "" }, "Cancel"),
    );
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const n = input.value.trim();
      if (!n) {
        input.focus();
        return;
      }
      setGuestName(n);
      done = true;
      resolve(guestName());
      closeSheet();
    });
    openSheet(form, () => {
      if (!done) resolve(null);
    });
    setTimeout(() => input.focus(), 50);
  });
}

const toastEl = document.getElementById("toast")!;
let toastTimer = 0;

export function toast(text: string, kind: "ok" | "error" = "ok"): void {
  toastEl.textContent = text;
  toastEl.className = `toast ${kind}`;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (toastEl.hidden = true), 2800);
}
