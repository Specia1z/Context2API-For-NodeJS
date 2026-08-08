/**
 * Project-level UI helpers.
 *
 * Everything here composes the real shadcn/ui primitives in
 * `@/components/ui/*` — it deliberately does NOT reimplement them. The earlier
 * version of this file hand-rolled Switch, Dialog and friends out of divs and
 * CSS, which cost accessibility (no roles, no keyboard handling) and produced a
 * real bug: the switch thumb was positioned with a hardcoded
 * `translate-x-4.5`, built by string concatenation, so Tailwind's scanner never
 * emitted the class and the knob rendered outside its track.
 *
 * Rule of thumb: if shadcn ships it, import it from `@/components/ui`. Only
 * genuinely app-specific shapes (a metric tile, an empty state) belong here.
 */
import type * as React from "react";
import { cn } from "@/lib/utils";
import { Loader2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button as ShadButton } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription,
} from "@/components/ui/dialog";
import { CardContent } from "@/components/ui/card";
import { Label } from "@/components/ui/label";

export { Input } from "@/components/ui/input";
export { Textarea } from "@/components/ui/textarea";
export { Switch } from "@/components/ui/switch";
export { Label } from "@/components/ui/label";
export { Separator } from "@/components/ui/separator";
export {
  Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter, CardAction,
} from "@/components/ui/card";
export {
  Dialog, DialogTrigger, DialogContent, DialogHeader, DialogFooter,
  DialogTitle, DialogDescription, DialogClose,
} from "@/components/ui/dialog";
export { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
export {
  Table, TableHeader, TableBody, TableRow, TableHead, TableCell, TableCaption,
} from "@/components/ui/table";
export {
  Select, SelectTrigger, SelectValue, SelectContent, SelectItem,
} from "@/components/ui/select";
export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider } from "@/components/ui/tooltip";
export { ScrollArea, ScrollBar } from "@/components/ui/scroll-area";
export { Toaster } from "@/components/ui/sonner";

/**
 * shadcn's CardContent, kept under the name the pages already use.
 *
 * An alias rather than a rename across six files: the indirection is one line
 * and keeps the diff focused on the components that actually changed.
 */
export const CardBody = CardContent;

/**
 * Semantic badge tones.
 *
 * shadcn ships default/secondary/destructive/outline; success and warning are
 * ours, driven by the --success/--warning tokens in index.css.
 */
const TONES = {
  default: "bg-secondary text-secondary-foreground",
  info: "bg-primary/15 text-primary border-transparent",
  success: "bg-success/15 text-success border-transparent",
  warn: "bg-warning/15 text-warning border-transparent",
  danger: "bg-destructive/15 text-destructive border-transparent",
} as const;

export type Tone = keyof typeof TONES;

export function StatusBadge({
  tone = "default", className, ...props
}: React.ComponentProps<typeof Badge> & { tone?: Tone }) {
  return <Badge variant="outline" className={cn(TONES[tone], className)} {...props} />;
}

/** Map an account/proxy status onto a tone, consistently across the app. */
export function statusTone(status: string): Tone {
  return ({
    active: "success", alive: "success",
    exhausted: "warn", unknown: "default",
    disabled: "danger", failed: "danger", dead: "danger",
    pending: "info",
  } as Record<string, Tone>)[status] ?? "default";
}

export function Spinner({ className }: { className?: string }) {
  return <Loader2 className={cn("size-4 animate-spin text-muted-foreground", className)} />;
}

export function Empty({ children }: { children: React.ReactNode }) {
  return <div className="py-10 text-center text-sm text-muted-foreground">{children}</div>;
}

/**
 * Labelled form field.
 *
 * Uses shadcn's Label so the control is properly associated for screen readers
 * and clicking the text focuses the input.
 */
export function Field({
  label, hint, htmlFor, children,
}: {
  label: string;
  hint?: string;
  htmlFor?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={htmlFor} className="text-xs text-muted-foreground">{label}</Label>
      {children}
      {hint && <p className="text-[11px] text-muted-foreground">{hint}</p>}
    </div>
  );
}

/**
 * Button with a `loading` affordance.
 *
 * shadcn's Button has no loading state, and every mutating action in this app
 * needs one — showing a spinner AND disabling the control, so a slow request
 * cannot be fired twice by an impatient click.
 *
 * `variant` maps this project's vocabulary onto shadcn's: "primary" → default,
 * "danger" → destructive. Keeping the alias means the pages read in the app's
 * own terms while the underlying component stays stock.
 */
export function Button({
  variant = "outline", loading, disabled, children, ...props
}: Omit<React.ComponentProps<typeof ShadButton>, "variant"> & {
  variant?: "primary" | "danger" | "outline" | "ghost" | "secondary" | "link" | "default";
  loading?: boolean;
}) {
  const mapped = ({ primary: "default", danger: "destructive" } as const)[
    variant as "primary" | "danger"
  ] ?? variant;
  return (
    <ShadButton variant={mapped as never} disabled={disabled || loading} {...props}>
      {loading && <Loader2 className="size-3.5 animate-spin" />}
      {children}
    </ShadButton>
  );
}

/**
 * Confirmation/detail modal over shadcn's Dialog.
 *
 * Radix handles focus trapping, Escape, scroll locking and aria wiring — all of
 * which the previous hand-rolled version either got wrong or skipped.
 */
export function Modal({
  open, onClose, title, description, children, wide,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  children: React.ReactNode;
  wide?: boolean;
}) {
  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className={cn(wide && "sm:max-w-3xl")}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        {children}
      </DialogContent>
    </Dialog>
  );
}
