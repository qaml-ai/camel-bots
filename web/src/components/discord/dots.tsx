/**
 * Discord's loading dots: three, in the colour of the words around them (keyframes `dc-dots`, index.css). One
 * component for every place that waits: the chat's cards, the private token field and a dashboard's busy buttons.
 */
export function Dots() {
  return (
    <span aria-hidden className="inline-flex gap-[3px]">
      {[0, 0.2, 0.4].map((delay) => (
        <i key={delay} className="size-1.5 rounded-full bg-current [animation:dc-dots_1.4s_ease-in-out_infinite_both]" style={{ animationDelay: `${delay}s` }} />
      ))}
    </span>
  );
}
