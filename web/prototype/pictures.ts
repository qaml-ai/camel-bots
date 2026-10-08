// Sample pictures for "Upload a picture" and for avatars read from Discord.
// Prototype only: drawn inline, nothing is uploaded or fetched.
const svg = (body: string) =>
  "data:image/svg+xml," +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96">${body}</svg>`,
  );

export const PICTURES: { id: string; label: string; src: string }[] = [
  {
    id: "dice",
    label: "Red die",
    src: svg(
      `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ff8a5b"/><stop offset="1" stop-color="#d6336c"/></linearGradient></defs>` +
        `<rect width="96" height="96" fill="url(#g)"/>` +
        `<g transform="rotate(-14 48 50)"><rect x="25" y="27" width="46" height="46" rx="11" fill="#fff"/>` +
        `<g fill="#2b2d42"><circle cx="37" cy="39" r="4.6"/><circle cx="59" cy="39" r="4.6"/><circle cx="48" cy="50" r="4.6"/><circle cx="37" cy="61" r="4.6"/><circle cx="59" cy="61" r="4.6"/></g></g>`,
    ),
  },
  {
    id: "cat",
    label: "Orange cat",
    src: svg(
      `<rect width="96" height="96" fill="#79c3f2"/>` +
        `<path d="M21 44 26 15 45 31Z M75 44 70 15 51 31Z" fill="#f29b4b"/>` +
        `<path d="M27 39 29 24 39 33Z M69 39 67 24 57 33Z" fill="#ffd2a8"/>` +
        `<ellipse cx="48" cy="56" rx="31" ry="27" fill="#f29b4b"/>` +
        `<g fill="#2b2d42"><ellipse cx="37" cy="52" rx="3.6" ry="4.6"/><ellipse cx="59" cy="52" rx="3.6" ry="4.6"/></g>` +
        `<path d="M44.5 61h7l-3.5 3.6z" fill="#d6336c"/>` +
        `<path d="M48 64.6c-1.6 3-5.4 3.4-7 1.6M48 64.6c1.6 3 5.4 3.4 7 1.6" stroke="#2b2d42" stroke-width="1.8" fill="none" stroke-linecap="round"/>`,
    ),
  },
  {
    id: "sunset",
    label: "Sunset hills",
    src: svg(
      `<defs><linearGradient id="s" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#5b4bd6"/><stop offset=".65" stop-color="#ff8a5b"/></linearGradient></defs>` +
        `<rect width="96" height="96" fill="url(#s)"/>` +
        `<circle cx="48" cy="56" r="17" fill="#ffd166"/>` +
        `<path d="M0 66c18-12 34-12 52-2s30 8 44 0v32H0Z" fill="#2f6b4f"/>` +
        `<path d="M0 78c22-8 40-6 58 2s28 6 38 2v14H0Z" fill="#214d39"/>`,
    ),
  },
];
export const pictureSrc = (id?: string) =>
  id ? PICTURES.find((p) => p.id === id)?.src : undefined;
