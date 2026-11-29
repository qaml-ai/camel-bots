import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"
import { Tabs as TabsPrimitive } from "radix-ui"

function Tabs({
  className,
  orientation = "horizontal",
  ...props
}: React.ComponentProps<typeof TabsPrimitive.Root>) {
  return (
    <TabsPrimitive.Root
      data-slot="tabs"
      data-orientation={orientation}
      orientation={orientation}
      className={cn(
        "group/tabs flex gap-2 data-[orientation=horizontal]:flex-col",
        className
      )}
      {...props}
    />
  )
}

const tabsListVariants = cva(
  "group/tabs-list inline-flex w-fit items-center justify-center rounded-lg p-[3px] text-muted-foreground group-data-[orientation=horizontal]/tabs:h-9 group-data-[orientation=vertical]/tabs:h-fit group-data-[orientation=vertical]/tabs:flex-col data-[variant=line]:rounded-none",
  {
    variants: {
      variant: {
        default: "bg-muted",
        line: "gap-1 bg-transparent",
        // Discord's text tabs on a thin line (the Discord-style UI; colours from .discord in index.css), at their own
        // size: a row too long for its width scrolls sideways, with no scrollbar and a fade at an edge with more behind
        // it, over the padding (8px, and on a phone the column's 16px gutter, so the row runs to the screen's edge and
        // what's cut off fades outside the column). The padding also leaves room for the keyboard's ring. The line is a
        // background clipped to the content box, so it doesn't scroll, and a second mask layer keeps it solid under
        // the fade. FADE in useScrollRow matches the fade's lengths. contain: its tabs never widen what holds it.
        underline: cn(
          "relative -mx-2 -mt-1 w-[calc(100%+1rem)] justify-start [contain:inline-size] gap-5 overflow-x-auto overflow-y-hidden overscroll-x-contain rounded-none bg-transparent p-0 px-2 pt-1 pb-0 [scrollbar-width:none] group-data-[orientation=horizontal]/tabs:h-auto [&::-webkit-scrollbar]:hidden max-sm:-mx-4 max-sm:w-[calc(100%+2rem)] max-sm:px-4",
          // A row scrolled to its end keeps room after the last tab (its count, its ring): a scroll box leaves its own end
          // padding out, so a spacer holds it, exactly the padding (the gap before it, its 1px, less a margin).
          "after:-ms-[13px] after:block after:w-px after:flex-none after:content-[''] max-sm:after:-ms-[5px]",
          "bg-[linear-gradient(var(--border),var(--border))] bg-[length:100%_1px] bg-bottom bg-no-repeat bg-clip-content",
          "data-[fade]:[mask-image:var(--fade),linear-gradient(#000,#000)] data-[fade]:[mask-size:100%_100%,100%_2px] data-[fade]:[mask-position:0_0,0_100%] data-[fade]:[mask-repeat:no-repeat]",
          "data-[fade=both]:[--fade:linear-gradient(to_right,transparent,#000_24px,#000_calc(100%-32px),transparent)] data-[fade=end]:[--fade:linear-gradient(to_right,#000_calc(100%-32px),transparent)] data-[fade=start]:[--fade:linear-gradient(to_right,transparent,#000_24px)]",
          "max-sm:data-[fade=both]:[--fade:linear-gradient(to_right,transparent,#000_16px,#000_calc(100%-24px),transparent)] max-sm:data-[fade=end]:[--fade:linear-gradient(to_right,#000_calc(100%-24px),transparent)] max-sm:data-[fade=start]:[--fade:linear-gradient(to_right,transparent,#000_16px)]",
        ),
      },
    },
    defaultVariants: {
      variant: "default",
    },
  }
)

function TabsList({
  className,
  variant = "default",
  ref,
  ...props
}: React.ComponentProps<typeof TabsPrimitive.List> &
  VariantProps<typeof tabsListVariants>) {
  const list = React.useRef<HTMLDivElement>(null)
  const fade = useScrollRow(list, variant === "underline")
  return (
    <TabsPrimitive.List
      ref={(node) => {
        list.current = node
        if (typeof ref === "function") ref(node)
        else if (ref) ref.current = node
      }}
      data-slot="tabs-list"
      data-variant={variant}
      data-fade={fade}
      className={cn(tabsListVariants({ variant }), className)}
      {...props}
    />
  )
}

/** How far the underline row's fade reaches in from each edge (its classes above): wider than a phone, and on one. */
const FADE = { wide: { start: 24, end: 32 }, phone: { start: 16, end: 24 } }

/**
 * A row of tabs wider than its box (`on`): which edges hide more tabs (for the fade), and the picked tab kept in sight
 * when it changes, by scrolling the row alone, never the page.
 */
function useScrollRow(list: React.RefObject<HTMLDivElement | null>, on: boolean) {
  const [fade, setFade] = React.useState<"start" | "end" | "both" | undefined>(undefined)
  React.useEffect(() => {
    const row = list.current
    if (!on || !row) return
    const measure = () => {
      const start = row.scrollLeft > 1
      const end = row.scrollLeft + row.clientWidth < row.scrollWidth - 1
      setFade(start && end ? "both" : start ? "start" : end ? "end" : undefined)
    }
    const reveal = (smooth: boolean) => {
      const tab = row.querySelector<HTMLElement>("[role=tab][data-state=active]")
      if (!tab) return
      // Past the fade on either side.
      const fade = FADE[window.matchMedia("(max-width: 639.98px)").matches ? "phone" : "wide"]
      const left = tab.offsetLeft - fade.start
      const right = tab.offsetLeft + tab.offsetWidth + fade.end - row.clientWidth
      const target = row.scrollLeft > left ? left : row.scrollLeft < right ? right : null
      if (target === null) return
      const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches
      row.scrollTo({ left: Math.max(0, target), behavior: smooth && !still ? "smooth" : "auto" })
    }
    reveal(false)
    measure()
    // A tab picked (in sight, smoothly); or tabs or their words changed (a tab that appears before it, a count), which
    // can push the picked one out of sight: measure again.
    const picked = new MutationObserver((changes) => {
      reveal(changes.some((change) => change.attributeName === "data-state"))
      measure()
    })
    // The web font arriving after the first paint widens every tab.
    let gone = false
    void document.fonts?.ready.then(() => {
      if (gone) return
      reveal(false)
      measure()
    })
    picked.observe(row, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["data-state"] })
    const resized = new ResizeObserver(measure)
    resized.observe(row)
    row.addEventListener("scroll", measure, { passive: true })
    return () => {
      gone = true
      picked.disconnect()
      resized.disconnect()
      row.removeEventListener("scroll", measure)
    }
  }, [list, on])
  return fade
}

function TabsTrigger({
  className,
  onPointerDown,
  onKeyDown,
  onBlur,
  ...props
}: React.ComponentProps<typeof TabsPrimitive.Trigger>) {
  return (
    <TabsPrimitive.Trigger
      data-slot="tabs-trigger"
      // Radix focuses a pressed tab from code, which browsers ring like keyboard focus. data-pointer marks a tab
      // pressed with a mouse or finger until a key or leaving it, so the underline's ring is for the keyboard only.
      onPointerDown={(event) => {
        event.currentTarget.dataset.pointer = ""
        onPointerDown?.(event)
      }}
      onKeyDown={(event) => {
        delete event.currentTarget.dataset.pointer
        onKeyDown?.(event)
      }}
      onBlur={(event) => {
        delete event.currentTarget.dataset.pointer
        onBlur?.(event)
      }}
      className={cn(
        "relative inline-flex h-[calc(100%-1px)] flex-1 items-center justify-center gap-1.5 rounded-md border border-transparent px-2 py-1 text-sm font-medium whitespace-nowrap text-foreground/60 transition-all group-data-[orientation=vertical]/tabs:w-full group-data-[orientation=vertical]/tabs:justify-start hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring data-pointer:outline-none disabled:pointer-events-none disabled:opacity-50 group-data-[variant=default]/tabs-list:data-[state=active]:shadow-sm group-data-[variant=line]/tabs-list:data-[state=active]:shadow-none dark:text-muted-foreground dark:hover:text-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        "group-data-[variant=line]/tabs-list:bg-transparent group-data-[variant=line]/tabs-list:data-[state=active]:bg-transparent dark:group-data-[variant=line]/tabs-list:data-[state=active]:border-transparent dark:group-data-[variant=line]/tabs-list:data-[state=active]:bg-transparent",
        "data-[state=active]:bg-background data-[state=active]:text-foreground dark:data-[state=active]:border-input dark:data-[state=active]:bg-input/30 dark:data-[state=active]:text-foreground",
        "after:absolute after:bg-foreground after:opacity-0 after:transition-opacity group-data-[orientation=horizontal]/tabs:after:inset-x-0 group-data-[orientation=horizontal]/tabs:after:bottom-[-5px] group-data-[orientation=horizontal]/tabs:after:h-0.5 group-data-[orientation=vertical]/tabs:after:inset-y-0 group-data-[orientation=vertical]/tabs:after:-right-1 group-data-[orientation=vertical]/tabs:after:w-0.5 group-data-[variant=line]/tabs-list:data-[state=active]:after:opacity-100",
        // Underline: a muted label, brighter on hover, the active one bright with a 2px line over the list's divider.
        "group-data-[variant=underline]/tabs-list:h-auto group-data-[variant=underline]/tabs-list:flex-none group-data-[variant=underline]/tabs-list:border-0 group-data-[variant=underline]/tabs-list:px-0 group-data-[variant=underline]/tabs-list:pt-0.5 group-data-[variant=underline]/tabs-list:pb-[9px] group-data-[variant=underline]/tabs-list:text-muted-foreground group-data-[variant=underline]/tabs-list:hover:text-foreground",
        "group-data-[variant=underline]/tabs-list:data-[state=active]:bg-transparent group-data-[variant=underline]/tabs-list:data-[state=active]:text-dc-strong dark:group-data-[variant=underline]/tabs-list:data-[state=active]:bg-transparent dark:group-data-[variant=underline]/tabs-list:data-[state=active]:text-dc-strong",
        "group-data-[variant=underline]/tabs-list:after:rounded-full group-data-[variant=underline]/tabs-list:after:bg-dc-strong group-data-[orientation=horizontal]/tabs:group-data-[variant=underline]/tabs-list:after:bottom-0 group-data-[variant=underline]/tabs-list:data-[state=active]:after:opacity-100",
        // Its focus: a 2px ring with room around the label, ending above the line. It's drawn on ::before, so the tab
        // keeps its size.
        "group-data-[variant=underline]/tabs-list:focus-visible:outline-none",
        "group-data-[variant=underline]/tabs-list:before:pointer-events-none group-data-[variant=underline]/tabs-list:before:absolute group-data-[variant=underline]/tabs-list:before:-inset-x-2 group-data-[variant=underline]/tabs-list:before:-top-0.5 group-data-[variant=underline]/tabs-list:before:bottom-[5px] group-data-[variant=underline]/tabs-list:before:rounded-md group-data-[variant=underline]/tabs-list:focus-visible:not-data-pointer:before:border-2 group-data-[variant=underline]/tabs-list:focus-visible:not-data-pointer:before:border-ring",
        className
      )}
      {...props}
    />
  )
}

function TabsContent({
  className,
  ...props
}: React.ComponentProps<typeof TabsPrimitive.Content>) {
  return (
    <TabsPrimitive.Content
      data-slot="tabs-content"
      // A panel is a Tab stop (Radix), so it shows the keyboard's ring, 2px out. No outline-none: in Tailwind 4 it
      // would hide the ring.
      className={cn("flex-1 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring", className)}
      {...props}
    />
  )
}

export { Tabs, TabsList, TabsTrigger, TabsContent, tabsListVariants }
