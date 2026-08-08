/**
 * Brand icons for the model catalog.
 *
 * Sourced from @lobehub/icons, importing each brand's Mono component directly
 * the package root. The root re-exports ~800 brands and pulls in antd via the
 * package's peer deps; a namespace import would drag all of that into a bundle
 * that ships as a single inlined HTML file. These deep imports are what keep
 * the cost proportional to what is actually used.
 *
 * The upstream catalog carries 35 id prefixes; 30 have an icon here. The rest
 * fall back to a coloured initial (see BrandIcon), which is also what a brand
 * added upstream tomorrow will get — the catalog must never render a hole just
 * because an icon is missing.
 */
import Alibaba from "@lobehub/icons/es/Alibaba/components/Mono";
import Anthropic from "@lobehub/icons/es/Anthropic/components/Mono";
import Arcee from "@lobehub/icons/es/Arcee/components/Mono";
import Aws from "@lobehub/icons/es/Aws/components/Mono";
import Bfl from "@lobehub/icons/es/Bfl/components/Mono";
import ByteDance from "@lobehub/icons/es/ByteDance/components/Mono";
import Cohere from "@lobehub/icons/es/Cohere/components/Mono";
import DeepSeek from "@lobehub/icons/es/DeepSeek/components/Mono";
import FishAudio from "@lobehub/icons/es/FishAudio/components/Mono";
import Google from "@lobehub/icons/es/Google/components/Mono";
import Inception from "@lobehub/icons/es/Inception/components/Mono";
import Kling from "@lobehub/icons/es/Kling/components/Mono";
import Kwaipilot from "@lobehub/icons/es/Kwaipilot/components/Mono";
import Meta from "@lobehub/icons/es/Meta/components/Mono";
import Minimax from "@lobehub/icons/es/Minimax/components/Mono";
import Moonshot from "@lobehub/icons/es/Moonshot/components/Mono";
import Morph from "@lobehub/icons/es/Morph/components/Mono";
import Mistral from "@lobehub/icons/es/Mistral/components/Mono";
import Nvidia from "@lobehub/icons/es/Nvidia/components/Mono";
import OpenAI from "@lobehub/icons/es/OpenAI/components/Mono";
import Perplexity from "@lobehub/icons/es/Perplexity/components/Mono";
import Poolside from "@lobehub/icons/es/Poolside/components/Mono";
import Recraft from "@lobehub/icons/es/Recraft/components/Mono";
import Stepfun from "@lobehub/icons/es/Stepfun/components/Mono";
import Tencent from "@lobehub/icons/es/Tencent/components/Mono";
import Voyage from "@lobehub/icons/es/Voyage/components/Mono";
import XAI from "@lobehub/icons/es/XAI/components/Mono";
import XiaomiMiMo from "@lobehub/icons/es/XiaomiMiMo/components/Mono";
import ZAI from "@lobehub/icons/es/ZAI/components/Mono";

/** id prefix → icon component. Keys match the catalog's `id.split("/")[0]`. */
const ICONS: Record<string, any> = {
  alibaba: Alibaba,
  amazon: Aws, // upstream says "amazon"; the icon set calls it AWS
  anthropic: Anthropic,
  "arcee-ai": Arcee,
  bfl: Bfl,
  bytedance: ByteDance,
  cohere: Cohere,
  deepseek: DeepSeek,
  "fish-audio": FishAudio,
  google: Google,
  inception: Inception,
  klingai: Kling,
  kwaipilot: Kwaipilot,
  meta: Meta,
  minimax: Minimax,
  mistral: Mistral,
  moonshotai: Moonshot,
  morph: Morph,
  nvidia: Nvidia,
  openai: OpenAI,
  perplexity: Perplexity,
  poolside: Poolside,
  recraft: Recraft,
  stepfun: Stepfun,
  tencent: Tencent,
  voyage: Voyage,
  xai: XAI,
  xiaomi: XiaomiMiMo,
  zai: ZAI,
};

/** Deterministic colour for a brand with no icon, so it stays stable per name. */
function fallbackHue(name: string) {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 360;
  return h;
}

export function hasBrandIcon(brand: string) {
  return brand in ICONS;
}

export function BrandIcon({ brand, size = 16 }: { brand: string; size?: number }) {
  const Icon = ICONS[brand];
  if (Icon) return <Icon size={size} />;
  const hue = fallbackHue(brand);
  return (
    <span
      className="grid shrink-0 place-items-center rounded font-semibold"
      style={{
        width: size,
        height: size,
        fontSize: size * 0.55,
        background: `oklch(0.55 0.13 ${hue} / 0.18)`,
        color: `oklch(0.62 0.15 ${hue})`,
      }}
      aria-hidden
    >
      {brand[0]?.toUpperCase() ?? "?"}
    </span>
  );
}
