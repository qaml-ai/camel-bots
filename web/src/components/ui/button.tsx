import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"
import { Slot } from "radix-ui"

// Discord's own button kinds, for the Discord-style UI (Discord's colours under .discord in index.css, with stand-ins
// in the light and dark themes). Disabled, a button turns dark grey with faint text instead of fading its colour.
const discordFilled = "text-white disabled:bg-muted disabled:text-dc-faint disabled:opacity-100"

// Focus (docs/discord-ui.md): the keyboard's ring, 2px in the ring colour, 2px out, the same on every kind. No
// outline-none: in Tailwind 4 it would hide the ring. `transition`, not `transition-all`, so the ring shows at once.
const buttonVariants = cva(
  "inline-flex shrink-0 items-center justify-center gap-2 rounded-md text-sm font-medium whitespace-nowrap transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-primary/90",
        destructive:
          "bg-destructive text-white hover:bg-destructive/90 dark:bg-destructive/60",
        outline:
          "border bg-background shadow-xs hover:bg-accent hover:text-accent-foreground dark:border-input dark:bg-input/30 dark:hover:bg-input/50",
        secondary:
          "bg-secondary text-secondary-foreground hover:bg-secondary/80",
        ghost:
          "hover:bg-accent hover:text-accent-foreground dark:hover:bg-accent/50",
        link: "text-primary underline-offset-4 hover:underline",
        blurple: `bg-brand hover:bg-dc-blurple-hover ${discordFilled}`,
        green: `bg-dc-green hover:bg-dc-green-hover ${discordFilled}`,
        // White on Discord's grey; the theme's own text on the light theme's pale grey.
        grey: `bg-secondary hover:bg-dc-grey-hover ${discordFilled} text-secondary-foreground`,
        // Discord's own red in every theme (the light and dark themes' destructive is a softer one).
        danger: `bg-[#da373c] hover:bg-dc-red-hover ${discordFilled}`,
        "text-link":
          "text-foreground underline-offset-4 hover:underline disabled:text-dc-faint disabled:opacity-100",
      },
      size: {
        default: "h-9 px-4 py-2 has-[>svg]:px-3",
        xs: "h-6 gap-1 rounded-md px-2 text-xs has-[>svg]:px-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-8 gap-1.5 rounded-md px-3 has-[>svg]:px-2.5",
        lg: "h-10 rounded-md px-6 has-[>svg]:px-4",
        icon: "size-9",
        "icon-xs": "size-6 rounded-md [&_svg:not([class*='size-'])]:size-3",
        "icon-sm": "size-8",
        "icon-lg": "size-10",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

function Button({
  className,
  variant = "default",
  size = "default",
  asChild = false,
  ...props
}: React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean
  }) {
  const Comp = asChild ? Slot.Root : "button"

  return (
    <Comp
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  )
}

export { Button, buttonVariants }
