/**
 * Inside Discord the shell is a frame that can't open a tab or go anywhere else: a link (a page's link cell, its
 * mentions, "Made with camelAI") opens through Discord's own "leaving Discord" step instead, `open`. Every press on a
 * link is taken first (capture), so no part of a page can send the frame away. A link to the shell's own host goes
 * nowhere: there is nothing else of ours to show in the frame.
 */
export function sendLinksThroughDiscord(open: (url: string) => void) {
  const press = (event: MouseEvent) => {
    if (event.type === "auxclick" && event.button !== 1) return;
    const target = event.target instanceof Element ? event.target : null;
    const link = target?.closest<HTMLAnchorElement>("a[href]");
    if (!link || link.hasAttribute("download")) return;
    let url: URL;
    try { url = new URL(link.href, window.location.href); } catch { return; }
    if (url.protocol !== "https:" && url.protocol !== "http:") return;
    event.preventDefault();
    if (url.origin !== window.location.origin) open(url.href);
  };
  document.addEventListener("click", press, true);
  document.addEventListener("auxclick", press, true);
}
