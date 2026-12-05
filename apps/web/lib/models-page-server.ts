import type { CatalogModelPricingItem } from "@/lib/dmit/client";
import {
  DASHBOARD_CATALOG_MODELS,
  IMAGE_PLAYGROUND_DEFAULT_MODEL,
  type ModelCatalogEntry,
} from "@/lib/model-catalog";
import {
  buildPackageUsageEstimates,
  getDefaultAvailableImageModel,
} from "@/lib/model-cost-estimate";
import {
  buildModelsTableRows,
} from "@/lib/models-page";
import { summarizePublicRegistryStats } from "@/lib/public-model-registry";
import { TOKFAI_RECOMMENDED_MODEL } from "@/lib/tokfai-api";
import { dashboardLabel, type DashboardLocale } from "@/lib/dashboard-safe/labels";
import {
  buildFallbackModelsClientData,
  logDashboardSsrFailOpen,
} from "@/lib/dashboard-safe/catalog-fallback";

import type { ModelsClientData } from "@/lib/dashboard-safe/dtos/models";

export type { ModelsClientData } from "@/lib/dashboard-safe/dtos/models";

function liveEntriesFromPricing(
  catalogPricing: CatalogModelPricingItem[]
): ModelCatalogEntry[] {
  return catalogPricing.map((item) => {
    const image = item.billing_type === "image" || item.model_type === "image";
    return {
      id: item.model_id,
      displayName: item.display_name || item.model_id,
      type: image ? "image" : "chat",
      status: "available",
      billingUnit: image ? "image" : "token",
      description: item.display_name || item.model_id,
      pricing: image
        ? {
            mode: "per_request",
            creditsPerRequest: item.image_credits_per_generation ?? 0,
            referenceYuanPerRequest: { min: 0, max: 0 },
          }
        : {
            mode: "token",
            inputPerMillionYuan: { min: 0, max: 0 },
            outputPerMillionYuan: { min: 0, max: 0 },
          },
    };
  });
}

export function buildModelsClientData(
  catalogPricing: CatalogModelPricingItem[],
  locale: DashboardLocale = "en",
  options?: { live?: boolean }
): ModelsClientData {
  try {
    const t = (key: string) => dashboardLabel(key, locale);
    const defaultImageEntry = getDefaultAvailableImageModel();
    const live = options?.live === true;
    const entries = live ? liveEntriesFromPricing(catalogPricing) : DASHBOARD_CATALOG_MODELS;
    const registryStats = live
      ? {
          totalAvailable: entries.length,
          chatCount: entries.filter((model) => model.type === "chat").length,
          imageCount: entries.filter((model) => model.type === "image").length,
        }
      : summarizePublicRegistryStats();

    return {
      catalogSource: live ? "api" : "static",
      stats: {
        ...registryStats,
        defaultModelId: TOKFAI_RECOMMENDED_MODEL,
      },
      rows: buildModelsTableRows(
        entries,
        catalogPricing,
        t,
        locale
      ),
      packageRows: buildPackageUsageEstimates(catalogPricing, t),
      defaultImage: defaultImageEntry?.id ?? IMAGE_PLAYGROUND_DEFAULT_MODEL,
      hasCatalogPricing: catalogPricing.length > 0,
    };
  } catch (error) {
    logDashboardSsrFailOpen(error, "buildModelsClientData");
    return buildFallbackModelsClientData();
  }
}
