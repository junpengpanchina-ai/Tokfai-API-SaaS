import type { OpenAiModelListItem } from "../catalog/modelPricing.js";

export type SellableVideoInput = {
  modelType: string | null;
  enabled: boolean;
  visible: boolean;
  routeEnabled: boolean;
  upstreamConfigured: boolean;
  variants: Array<{
    enabled: boolean;
    sale_unit: string | null;
    sale_points_per_unit: number | null;
  }>;
};

export function isSellableVideoModel(input: SellableVideoInput): boolean {
  if (input.modelType !== "video" || !input.enabled || !input.visible) return false;
  if (!input.routeEnabled || !input.upstreamConfigured) return false;
  return input.variants.some((variant) => isSellableVariant(variant));
}

export function isSellableVariant(variant: {
  enabled: boolean;
  sale_unit: string | null;
  sale_points_per_unit: number | null;
}): boolean {
  return (
    variant.enabled &&
    (variant.sale_unit === "per_second" || variant.sale_unit === "per_request") &&
    typeof variant.sale_points_per_unit === "number" &&
    variant.sale_points_per_unit > 0
  );
}

export function videoListItem(model: { id: string; display_name: string | null }): OpenAiModelListItem {
  const name = model.display_name?.trim() || model.id;
  return {
    id: model.id,
    object: "model",
    created: 0,
    owned_by: "tokfai",
    name,
    display_name: name,
    title: name,
    capabilities: {
      chat: false,
      stream: false,
      tools: false,
      image: false,
      coding: false,
    },
  };
}
