import * as React from "react"

import { cn } from "@/lib/utils"

/**
 * Card primitives, retuned for a dense dashboard.
 *
 * Two deliberate departures from stock shadcn:
 *
 * 1. SCALE. Stock uses `py-6` + `px-6` + `gap-6` — 24px everywhere. That is
 *    sized for marketing pages with one card per viewport. This console packs
 *    four metric cards, a chart and three info panels onto one screen, where
 *    24px of chrome per card leaves the content cramped inside a mostly-empty
 *    box. Everything steps down to a 16px rhythm (20px on the header's bottom
 *    edge) which roughly doubles the usable content area per card.
 *
 * 2. HEADER LAYOUT. Stock CardHeader is a grid whose children stack in rows,
 *    with side-by-side placement only when a child is marked `data-slot=
 *    "card-action"`. Every page here writes `<CardHeader><CardTitle/><Badge/>
 *    </CardHeader>` expecting a row — so the badge was silently dropping onto
 *    its own line under the title, in all seven pages. The header is now a
 *    flex row (title left, everything else right), which is what the call
 *    sites already assume. CardAction still works for explicit placement.
 */

function Card({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="card"
      className={cn(
        "flex flex-col rounded-xl border bg-card text-card-foreground",
        "shadow-[var(--shadow-card)]",
        className
      )}
      {...props}
    />
  )
}

function CardHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="card-header"
      className={cn(
        "flex items-center justify-between gap-3 px-4 pt-4 pb-3",
        className
      )}
      {...props}
    />
  )
}

function CardTitle({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="card-title"
      className={cn(
        "text-[13px] font-semibold leading-none tracking-tight",
        className
      )}
      {...props}
    />
  )
}

function CardDescription({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="card-description"
      className={cn("text-xs text-muted-foreground", className)}
      {...props}
    />
  )
}

function CardAction({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="card-action"
      className={cn("ml-auto shrink-0", className)}
      {...props}
    />
  )
}

function CardContent({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="card-content"
      // pb only when this is the last child: a card that is header+content
      // needs bottom padding, one with a footer must not double it up.
      className={cn("px-4 pb-4 last:pb-4 [&:not(:last-child)]:pb-3", className)}
      {...props}
    />
  )
}

function CardFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="card-footer"
      className={cn("flex items-center px-4 pb-4 [.border-t]:pt-3", className)}
      {...props}
    />
  )
}

export {
  Card,
  CardHeader,
  CardFooter,
  CardTitle,
  CardAction,
  CardDescription,
  CardContent,
}
