export type PlaygroundChatModelOption = {
  id: string;
  displayName: string;
  description: string;
};

/** Routing aliases stay in code. Concrete models come from GET /v1/models. */
export const PLAYGROUND_ROUTE_ALIASES = [
  "auto-fast",
  "auto-pro",
  "auto-cheap",
  "gpt-5",
] as const;

export async function fetchPlaygroundModelIds(): Promise<string[]> {
  const base = (process.env.NEXT_PUBLIC_DMIT_API_BASE ?? "https://api.tokfai.com").replace(
    /\/$/,
    ""
  );
  const response = await fetch(`${base}/v1/models`, { cache: "no-store" });
  if (!response.ok) {
    throw new Error("models_unavailable");
  }
  const body = (await response.json()) as { data?: Array<{ id?: string }> };
  const live = Array.isArray(body.data)
    ? body.data
        .map((row) => row.id)
        .filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
  return [
    ...PLAYGROUND_ROUTE_ALIASES,
    ...live.filter((id) => !PLAYGROUND_ROUTE_ALIASES.includes(id as (typeof PLAYGROUND_ROUTE_ALIASES)[number])),
  ];
}

/** Keep the requested model only when it is one of the options the user can see. */
export function reconcilePlaygroundModel(
  selected: string,
  options: readonly string[]
): string {
  if (options.includes(selected)) return selected;
  return options[0] ?? selected;
}

export function getChatModelById(modelId: string): PlaygroundChatModelOption {
  return {
    id: modelId,
    displayName: modelId,
    description: "",
  };
}
