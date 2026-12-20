/**
 * A scrollbar in the Glowtank language for a scrolling list: the native bar is hidden
 * (CSS `.glass-scroll`), a slim unlit glass track with a small softly glowing violet thumb
 * shows where the list is, and the list's edges fade where more is hidden. The thumb can be
 * dragged; clicking the track pages. Returns the track element (place it next to the list,
 * inside a positioned wrapper).
 */
import { h } from "./dom";

export function glassScroll(list: HTMLElement): HTMLElement {
  list.classList.add("glass-scroll");
  const thumb = h("span", "glass-thumb");
  const track = h("div", { class: "glass-track", "aria-hidden": "true" }, thumb);
  const update = () => {
    const { scrollTop, scrollHeight, clientHeight } = list;
    const scrollable = scrollHeight > clientHeight + 1;
    track.classList.toggle("off", !scrollable);
    list.classList.toggle("fade-top", scrollable && scrollTop > 2);
    list.classList.toggle("fade-bottom", scrollable && scrollTop < scrollHeight - clientHeight - 2);
    if (!scrollable) return;
    const th = track.clientHeight;
    const size = Math.max(28, (clientHeight / scrollHeight) * th);
    const top = (scrollTop / (scrollHeight - clientHeight)) * (th - size);
    thumb.style.height = `${size}px`;
    thumb.style.transform = `translateY(${top}px)`;
  };
  // Scrolled to the end (wheel, thumb, keys): stays at the end when the box or the content
  // changes size (meters and notes filling in, rows growing), so the last row stays whole.
  let pinned = false;
  const atEnd = () => list.scrollTop >= list.scrollHeight - list.clientHeight - 2;
  list.addEventListener(
    "scroll",
    () => {
      pinned = list.scrollHeight > list.clientHeight + 1 && atEnd();
      update();
    },
    { passive: true },
  );
  const resized = new ResizeObserver(() => {
    if (pinned && !atEnd()) list.scrollTop = list.scrollHeight;
    update();
  });
  resized.observe(list);
  for (const child of list.children) resized.observe(child);
  // Drag the thumb.
  thumb.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    e.stopPropagation();
    thumb.setPointerCapture(e.pointerId);
    thumb.classList.add("drag");
    const y0 = e.clientY;
    const s0 = list.scrollTop;
    const move = (ev: PointerEvent) => {
      const range = track.clientHeight - thumb.offsetHeight;
      if (range > 0) list.scrollTop = s0 + ((ev.clientY - y0) / range) * (list.scrollHeight - list.clientHeight);
    };
    const up = () => {
      thumb.classList.remove("drag");
      thumb.removeEventListener("pointermove", move);
      thumb.removeEventListener("pointerup", up);
      thumb.removeEventListener("pointercancel", up);
    };
    thumb.addEventListener("pointermove", move);
    thumb.addEventListener("pointerup", up);
    thumb.addEventListener("pointercancel", up);
  });
  // Click the track: a page up or down.
  track.addEventListener("pointerdown", (e) => {
    if (e.target !== track) return;
    const r = thumb.getBoundingClientRect();
    list.scrollBy({ top: (e.clientY < r.top ? -1 : 1) * list.clientHeight * 0.9, behavior: "smooth" });
  });
  requestAnimationFrame(update);
  return track;
}
