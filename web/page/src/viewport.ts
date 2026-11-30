// The page held to what the screen shows above a phone's keyboard. Without
// it, an iPhone keeps the page as tall as the screen when its keyboard
// comes up and slides all of it up to bring the field into view: the
// header goes under the status bar and the message box floats above the
// keyboard. And when the keyboard goes, iOS's home screen apps (iOS 26)
// can leave the page offset and short, a black band where the keyboard
// was. So while a field has the keyboard, the screens (h-app, top-app in
// index.css) take the visual viewport's height and place; once it has
// gone, the whole screen again, scrolled back to the top. Also on coming
// back to the app, where iOS can leave the same.
const KEYBOARD = 80;

function typing(): boolean {
  const a = document.activeElement;
  if (!(a instanceof HTMLElement)) return false;
  if (a.isContentEditable || a instanceof HTMLTextAreaElement) return true;
  return a instanceof HTMLInputElement && !["checkbox", "radio", "button", "submit", "reset", "range", "file", "color", "image"].includes(a.type);
}

export function fitViewport(): void {
  const v = window.visualViewport;
  if (!v) return;
  const root = document.documentElement;
  let frame = 0;
  const fit = () => {
    frame = 0;
    // The layout viewport's height, which the keyboard leaves as it is.
    const full = root.clientHeight;
    if (typing() && v.height < full - KEYBOARD) {
      root.style.setProperty("--app-h", `${v.height}px`);
      root.style.setProperty("--app-top", `${v.offsetTop}px`);
      root.dataset.keyboard = "";
    } else {
      root.style.removeProperty("--app-h");
      root.style.removeProperty("--app-top");
      delete root.dataset.keyboard;
      if (window.scrollX !== 0 || window.scrollY !== 0 || v.offsetTop !== 0) window.scrollTo(0, 0);
    }
  };
  const soon = () => {
    if (!frame) frame = requestAnimationFrame(fit);
  };
  v.addEventListener("resize", soon);
  v.addEventListener("scroll", soon);
  window.addEventListener("focusin", soon);
  // The focus moves out before the keyboard has gone: once more after it.
  window.addEventListener("focusout", () => {
    soon();
    setTimeout(soon, 350);
  });
  window.addEventListener("pageshow", soon);
  document.addEventListener("visibilitychange", soon);
  fit();
}
