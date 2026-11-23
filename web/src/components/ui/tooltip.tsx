import * as React from "react"
import { cn } from "@/lib/utils"
import { Tooltip as TooltipPrimitive } from "radix-ui"

/** Whether a TooltipProvider is above: a Tip outside one (a test, a page of its own) brings its own. */
const Provided = React.createContext(false)

function TooltipProvider({
  delayDuration = 0,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Provider>) {
  return (
    <Provided.Provider value>
      <TooltipPrimitive.Provider
        data-slot="tooltip-provider"
        delayDuration={delayDuration}
        {...props}
      />
    </Provided.Provider>
  )
}

function Tooltip({
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Root>) {
  return <TooltipPrimitive.Root data-slot="tooltip" {...props} />
}

function TooltipTrigger({
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Trigger>) {
  return <TooltipPrimitive.Trigger data-slot="tooltip-trigger" {...props} />
}

/**
 * Discord's tooltip, the rail's look: the floating surface with a quiet 1px edge and a soft shadow (white with a
 * shadow in the light theme), 14px semibold words, 8px corners, 36px tall on one line. It pops in, as Discord's do,
 * with no slide. The edge is a ring, not a border, so the pointer sits flush on the tip's own box.
 */
const LOOK =
  "z-50 w-fit origin-(--radix-tooltip-content-transform-origin) rounded-md bg-popover px-3 py-[7px] text-sm font-semibold text-dc-strong shadow-[0_0_0_1px_var(--input),var(--dc-pop-shadow)] animate-in fade-in-0 zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95"

/**
 * The small pointer at what the tip is on (5px): the tip's surface with its edge on the two slanted sides. Its first
 * pixel covers the tip's ring, so the edge opens where the pointer joins it. Radix turns it to face each side. Its
 * point stays 6px from the element (`sideOffset`), clear of the keyboard's ring (2px out, 2px wide).
 */
function Pointer() {
  return (
    <TooltipPrimitive.Arrow asChild width={12} height={6}>
      <svg viewBox="0 0 12 6" aria-hidden className="overflow-visible">
        <path d="M0 0 L6 6 L12 0 Z" className="fill-popover" />
        <path d="M0 0.5 L6 5.8 L12 0.5" fill="none" className="stroke-input" strokeWidth={1} />
      </svg>
    </TooltipPrimitive.Arrow>
  )
}

function TooltipContent({
  className,
  sideOffset = 6,
  arrow = true,
  children,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Content> & { arrow?: boolean }) {
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Content
        data-slot="tooltip-content"
        sideOffset={sideOffset}
        className={cn(LOOK, className)}
        {...props}
      >
        {children}
        {arrow ? <Pointer /> : null}
      </TooltipPrimitive.Content>
    </TooltipPrimitive.Portal>
  )
}

/**
 * Tips show on mouse hover and on keyboard focus, never after a tap: a tap focuses the element too (after the pointer
 * is up, so the tooltip's own check misses it), and on a phone that would leave the tip on screen.
 */
function keyboardOnly(event: React.FocusEvent<HTMLElement>) {
  if (!(event.target as HTMLElement).matches(":focus-visible")) event.preventDefault()
}

/** Whether an element's words are cut short where it sits (wider than its box). */
const isCut = (element: Element | null) => !!element && element.scrollWidth > element.clientWidth

/** Whether words held to a few lines (`line-clamp-*`) are cut short: taller than the lines shown. */
const clampedShort = (element: HTMLElement) => {
  const clamp = getComputedStyle(element).getPropertyValue("-webkit-line-clamp")
  return !!clamp && clamp !== "none" && element.scrollHeight > element.clientHeight + 1
}

/** Whether the element, or words inside it, are cut short with "…": on one line, or held to a few. */
const cutShort = (on: HTMLElement | null) =>
  !!on && [on, ...on.querySelectorAll<HTMLElement>("*")].some(element => (isCut(element) && getComputedStyle(element).textOverflow === "ellipsis") || clampedShort(element))

/**
 * The words of a tip. Text that wraps leaves its box as wide as the box may get, with blank space after the lines, so
 * the box is set to its longest line (the words' own width, which the tip growing in does not change).
 */
function TipWords({ children }: { children: React.ReactNode }) {
  const box = React.useRef<HTMLSpanElement>(null)
  React.useLayoutEffect(() => {
    const words = box.current
    if (!words) return
    words.style.width = ""
    const widest = (words.firstElementChild as HTMLElement | null)?.offsetWidth
    if (widest) words.style.width = `${widest + 1}px`
  }, [children])
  return <span ref={box} className="block max-w-full"><span>{children}</span></span>
}

type TipProps = {
  /** What it says. Nothing (null, "", undefined): no tip. */
  text: React.ReactNode
  /** The side it opens on: over the element, unless said. */
  side?: "top" | "right" | "bottom" | "left"
  /** Only while the element's words (or words inside it) are cut short with "…", so it shows them whole. */
  cut?: boolean
  /** How long the pointer rests before it opens: quick, as Discord's on its icon buttons. */
  delay?: number
  /**
   * Whether a screen reader hears the tip as the element's description. Not when it only says the element's name
   * (its `aria-label`, or its own words cut short), so the name isn't said twice; `false` where the name says it in
   * other words.
   */
  describe?: boolean
  /**
   * Mounted on the first hover: for an element a page has many of (each message's time, a mention), where a tooltip
   * each would cost more than the elements. Only for an element that never takes the focus (the first hover draws it
   * again, inside the tooltip), so never a button or a link.
   */
  lazy?: boolean
  /**
   * The words are said to a screen reader too, after the element, for one that never takes the focus (a tag, a
   * mention): a tip shows on hover and focus only, so a screen reader never hears it there.
   */
  aloud?: boolean
  children: React.ReactElement
}

/**
 * Discord's tooltip on one element, in place of the browser's `title`: `<Tip text={t("Dismiss")}><Button …/></Tip>`.
 * It opens quickly on hover and on keyboard focus, never after a click or a tap, and closes as the pointer leaves; it
 * takes no pointer itself, so it never stands in the way of the control beside. An icon button keeps its
 * `aria-label`: the tip is for the eye.
 *
 * With no text it draws nothing, and the element stays where it was (a tip that comes and goes never remounts it).
 * On a disabled element, which takes no pointer, the tip is on a box around it, so it can say why it is off.
 */
function Tip({ text, side = "top", cut = false, delay = 80, describe, lazy = false, aloud = false, children }: TipProps) {
  const provided = React.useContext(Provided)
  const [open, setOpen] = React.useState(false)
  // A lazy tip: drawn once the pointer first comes (`over` while it is on the element).
  const [wanted, setWanted] = React.useState(!lazy)
  const over = React.useRef(false)
  const on = React.useRef<HTMLElement>(null)
  const has = !(text === null || text === undefined || text === "" || text === false)
  // Words gone while it shows (a button that is busy now): it closes, and words back later don't open it unasked.
  if (!has && open) setOpen(false)
  const props = children.props as { "aria-label"?: unknown; disabled?: unknown }
  const told = !aloud && (describe ?? !(cut || props["aria-label"] === text))
  const show = (next: boolean) => setOpen(next && has && (!cut || cutShort(on.current)))
  // Drawn on its first hover, it opens after its wait, as it would have, unless the pointer has left meanwhile. From
  // then on the tooltip hears the pointer itself.
  React.useEffect(() => {
    if (!lazy || !wanted || !over.current) return
    const wait = window.setTimeout(() => { if (over.current) show(true) }, delay)
    return () => window.clearTimeout(wait)
  }, [wanted]) // eslint-disable-line react-hooks/exhaustive-deps
  let tip: React.ReactNode = children
  if (wanted) {
    tip = (
      <Tooltip open={has && open} onOpenChange={show} delayDuration={delay} disableHoverableContent>
        <TooltipTrigger asChild ref={on as React.RefObject<HTMLButtonElement | null>} onFocus={keyboardOnly}>
          {has && props.disabled ? <span className="inline-flex max-w-full [&>:disabled]:pointer-events-none">{children}</span> : children}
        </TooltipTrigger>
        {/* A blank `aria-label` is a blank description: Radix reads the tip from it then. */}
        {has ? <TooltipContent side={side} collisionPadding={8} aria-label={told ? undefined : " "} className="pointer-events-none max-w-[min(320px,calc(100vw-16px))] text-balance break-words">
          <TipWords>{text}</TipWords>
        </TooltipContent> : null}
      </Tooltip>
    )
    if (!provided) tip = <TooltipPrimitive.Provider delayDuration={delay}>{tip}</TooltipPrimitive.Provider>
  }
  // A lazy one's box takes no room: it hears the pointer come and go, around the element and later its tooltip.
  if (lazy) tip = (
    <span className="contents" onPointerLeave={() => { over.current = false }} onPointerEnter={event => {
      if (event.pointerType === "touch") return
      over.current = true
      if (has) setWanted(true)
    }}>{tip}</span>
  )
  return <>{tip}{aloud && has ? <span className="sr-only">{text}</span> : null}</>
}

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider, Tip, keyboardOnly }
