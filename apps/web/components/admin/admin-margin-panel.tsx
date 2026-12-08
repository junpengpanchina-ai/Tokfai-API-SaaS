"use client";

import { useMemo, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";

import { AdminDebugCard } from "@/components/admin/admin-debug-card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  AdminApiError,
  createAdminMarginCost,
  createAdminMarginPurchase,
  type AdminMarginDashboard,
  type AdminMarginQuote,
} from "@/lib/admin/client";
import type { AdminDebug } from "@/lib/admin/server";
import { useI18n } from "@/lib/i18n/i18n-provider";

type FamilyFilter = "all" | "chat" | "image" | "video";

const COPY = {
  en: {
    title: "Purchase and margin",
    subtitle:
      "Unit economics only. Recharge payments are not revenue, and a missing cost does not delist the model.",
    cumulative: "GRSAI purchases (CNY)",
    weighted: "Weighted balance cost",
    withCost: "Models with cost",
    pending: "Cost pending",
    negative: "Negative margin",
    filterAll: "All",
    chat: "Chat",
    image: "Image",
    video: "Video",
    model: "Model",
    unit: "Unit",
    retail: "Retail CNY",
    cost: "Upstream cost",
    margin: "Margin",
    rate: "Margin rate",
    effective: "Cost effective",
    alert: "Alert",
    pendingLabel: "Cost pending",
    priceMissing: "Retail price pending",
    zeroPrice: "Retail is 0",
    negativeLabel: "Negative margin",
    mismatch: "Units cannot be mixed",
    unclassified: "Type pending confirmation. Not treated as chat.",
    noRetail: "—",
    purchaseTitle: "GRSAI purchase batch",
    paid: "Amount paid (CNY)",
    credits: "Upstream balance received",
    fee: "Payment fee (CNY)",
    fx: "FX loss (CNY)",
    purchasedAt: "Purchased at",
    note: "Note",
    voucher: "Voucher number",
    savePurchase: "Save purchase",
    costTitle: "Model cost version",
    modelId: "Model id",
    kind: "Cost type",
    input: "Input CNY / 1M tokens",
    output: "Output CNY / 1M tokens",
    cached: "Cached CNY / 1M tokens",
    perImage: "CNY / image",
    perVideo: "Video amount (CNY)",
    videoVariant: "Video variant key",
    videoUnit: "Video unit",
    perSecond: "Per second",
    perRequest: "Per request",
    effectiveFrom: "Effective from",
    source: "Source",
    saveCost: "Save cost",
    history: "Purchase history",
    total: "Total cost",
    unitCost: "CNY / balance",
    emptyHistory: "No purchase batches yet.",
    saved: "Saved.",
    perMillion: "CNY / 1M tokens",
    perImageUnit: "CNY / image",
    perSecondUnit: "CNY / second",
    perRequestUnit: "CNY / request",
    perGenerationUnit: "CNY / generation",
    unspecified: "Unit pending",
  },
  zh: {
    title: "采购与毛利",
    subtitle: "这里只做单位经济。充值金额不是收入。成本待补录的模型不会自动下架。",
    cumulative: "GRSAI 累计采购额",
    weighted: "加权采购成本",
    withCost: "有成本模型",
    pending: "成本待补录",
    negative: "负毛利模型",
    filterAll: "全部",
    chat: "Chat",
    image: "Image",
    video: "Video",
    model: "模型",
    unit: "单位",
    retail: "售价（人民币）",
    cost: "上游成本",
    margin: "毛利",
    rate: "毛利率",
    effective: "成本生效时间",
    alert: "提示",
    pendingLabel: "成本待补录",
    priceMissing: "售价待补录",
    zeroPrice: "售价为 0",
    negativeLabel: "负毛利",
    mismatch: "单位不能混算",
    unclassified: "类型待确认",
    noRetail: "—",
    purchaseTitle: "GRSAI 采购批次",
    paid: "实付人民币",
    credits: "获得的上游余额",
    fee: "支付手续费",
    fx: "汇率损耗",
    purchasedAt: "购买时间",
    note: "备注",
    voucher: "凭证编号",
    savePurchase: "保存采购",
    costTitle: "模型成本版本",
    modelId: "模型 ID",
    kind: "成本类型",
    input: "输入 人民币/100万 tokens",
    output: "输出 人民币/100万 tokens",
    cached: "缓存 人民币/100万 tokens",
    perImage: "人民币/次",
    perVideo: "视频金额（人民币）",
    videoVariant: "视频规格键（如 480p）",
    videoUnit: "视频计费单位",
    perSecond: "按秒",
    perRequest: "按次",
    effectiveFrom: "生效时间",
    source: "来源",
    saveCost: "保存成本",
    history: "采购批次",
    total: "总进货成本",
    unitCost: "单位余额成本",
    emptyHistory: "还没有采购批次。",
    saved: "已保存。",
    perMillion: "人民币/100万 tokens",
    perImageUnit: "人民币/次",
    perSecondUnit: "人民币/秒",
    perRequestUnit: "人民币/次",
    perGenerationUnit: "人民币/次",
    unspecified: "单位待定",
  },
};

type MarginCopy = { [K in keyof typeof COPY.en]: string };

function money(value: number | null): string {
  if (value == null) return "—";
  return value.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
}

function percent(value: number | null): string {
  if (value == null) return "—";
  return `${(value * 100).toFixed(2)}%`;
}

function parseRequired(raw: string): number | null {
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

function parseOptional(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

export function AdminMarginPanel({
  dashboard,
  debug,
}: {
  dashboard: AdminMarginDashboard;
  debug: AdminDebug | null;
}) {
  const router = useRouter();
  const { locale } = useI18n();
  const copy: MarginCopy = locale === "zh" ? COPY.zh : COPY.en;
  const [family, setFamily] = useState<FamilyFilter>("all");
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [costKind, setCostKind] = useState<"chat" | "image" | "video">("chat");

  const quotes = useMemo(() => {
    if (family === "all") return dashboard.quotes;
    return dashboard.quotes.filter((row) => row.family === family);
  }, [dashboard.quotes, family]);

  async function onPurchase(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    const paid = parseRequired(String(form.get("paid_rmb") ?? ""));
    const credits = parseRequired(String(form.get("upstream_credits") ?? ""));
    const fee = parseRequired(String(form.get("payment_fee_rmb") ?? "0"));
    const fx = parseRequired(String(form.get("fx_loss_rmb") ?? "0"));
    const purchasedAt = String(form.get("purchased_at") ?? "");
    if (paid == null || credits == null || fee == null || fx == null || !purchasedAt) {
      setError(copy.purchaseTitle);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await createAdminMarginPurchase(
        {
          paid_rmb: paid,
          upstream_credits: credits,
          payment_fee_rmb: fee,
          fx_loss_rmb: fx,
          purchased_at: new Date(purchasedAt).toISOString(),
          note: String(form.get("note") ?? ""),
          voucher_ref: String(form.get("voucher_ref") ?? ""),
        },
        crypto.randomUUID()
      );
      setMessage(copy.saved);
      router.refresh();
    } catch (caught) {
      setError(caught instanceof AdminApiError ? caught.message : copy.purchaseTitle);
    } finally {
      setBusy(false);
    }
  }

  async function onCost(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    const kind = String(form.get("cost_kind") ?? "chat");
    const body: Record<string, unknown> = {
      model_id: String(form.get("model_id") ?? "").trim(),
      cost_kind: kind,
      effective_from: new Date(String(form.get("effective_from") ?? "")).toISOString(),
      source: String(form.get("source") ?? "manual"),
    };
    if (kind === "chat") {
      body.input_rmb_per_million = parseOptional(String(form.get("input_rmb") ?? ""));
      body.output_rmb_per_million = parseOptional(String(form.get("output_rmb") ?? ""));
      body.cached_rmb_per_million = parseOptional(String(form.get("cached_rmb") ?? ""));
    } else if (kind === "image") {
      body.image_rmb_per_generation = parseRequired(String(form.get("image_rmb") ?? ""));
    } else {
      body.video_variant_key = String(form.get("video_variant_key") ?? "").trim();
      body.video_unit = String(form.get("video_unit") ?? "");
      body.video_rmb_per_unit = parseRequired(String(form.get("video_rmb") ?? ""));
    }
    setBusy(true);
    setError(null);
    try {
      await createAdminMarginCost(body, crypto.randomUUID());
      setMessage(copy.saved);
      router.refresh();
    } catch (caught) {
      setError(caught instanceof AdminApiError ? caught.message : copy.costTitle);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <div>
        <Badge variant="secondary">Admin</Badge>
        <h1 className="mt-3 text-3xl font-semibold tracking-tight">{copy.title}</h1>
        <p className="mt-1 text-sm text-muted-foreground">{copy.subtitle}</p>
      </div>
      {debug ? <AdminDebugCard debug={debug} /> : null}
      {message ? <p className="text-sm text-emerald-700">{message}</p> : null}
      {error ? <p className="text-sm text-destructive">{error}</p> : null}

      <div className="grid gap-3 md:grid-cols-5">
        <SummaryCard label={copy.cumulative} value={money(dashboard.summary.cumulative_purchase_rmb)} />
        <SummaryCard label={copy.weighted} value={money(dashboard.summary.weighted_unit_cost_rmb)} />
        <SummaryCard label={copy.withCost} value={String(dashboard.summary.models_with_cost)} />
        <SummaryCard label={copy.pending} value={String(dashboard.summary.models_cost_pending)} />
        <SummaryCard label={copy.negative} value={String(dashboard.summary.negative_margin_models)} />
      </div>

      <div className="flex flex-wrap gap-2">
        {(["all", "chat", "image", "video"] as const).map((item) => (
          <Button
            key={item}
            type="button"
            size="sm"
            variant={family === item ? "default" : "outline"}
            onClick={() => setFamily(item)}
          >
            {item === "all" ? copy.filterAll : item === "chat" ? copy.chat : item === "image" ? copy.image : copy.video}
          </Button>
        ))}
      </div>

      <div className="overflow-auto rounded border">
        <table className="w-full min-w-[880px] text-left text-sm">
          <thead className="bg-muted/40">
            <tr>
              <th className="px-3 py-2">{copy.model}</th>
              <th className="px-3 py-2">{copy.unit}</th>
              <th className="px-3 py-2">{copy.retail}</th>
              <th className="px-3 py-2">{copy.cost}</th>
              <th className="px-3 py-2">{copy.margin}</th>
              <th className="px-3 py-2">{copy.rate}</th>
              <th className="px-3 py-2">{copy.effective}</th>
              <th className="px-3 py-2">{copy.alert}</th>
            </tr>
          </thead>
          <tbody>
            {quotes.map((quote) => (
              <QuoteRows key={quote.model_id} quote={quote} copy={copy} />
            ))}
          </tbody>
        </table>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>{copy.purchaseTitle}</CardTitle>
        </CardHeader>
        <CardContent>
          <form className="grid gap-3 md:grid-cols-2" onSubmit={(event) => void onPurchase(event)}>
            <Field name="paid_rmb" label={copy.paid} />
            <Field name="upstream_credits" label={copy.credits} />
            <Field name="payment_fee_rmb" label={copy.fee} defaultValue="0" />
            <Field name="fx_loss_rmb" label={copy.fx} defaultValue="0" />
            <label className="flex flex-col gap-1 text-sm">
              {copy.purchasedAt}
              <Input name="purchased_at" type="datetime-local" required />
            </label>
            <Field name="voucher_ref" label={copy.voucher} type="text" />
            <label className="flex flex-col gap-1 text-sm md:col-span-2">
              {copy.note}
              <Input name="note" type="text" maxLength={500} />
            </label>
            <Button type="submit" disabled={busy}>
              {copy.savePurchase}
            </Button>
          </form>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{copy.history}</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-2 text-sm">
          {dashboard.purchases.length === 0 ? <p>{copy.emptyHistory}</p> : null}
          {dashboard.purchases.map((batch) => (
            <p key={batch.id}>
              {batch.purchased_at} · {copy.total} {money(batch.total_cost_rmb)} · {copy.unitCost}{" "}
              {money(batch.unit_credit_cost_rmb)}
              {batch.voucher_ref ? ` · ${batch.voucher_ref}` : ""}
            </p>
          ))}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{copy.costTitle}</CardTitle>
        </CardHeader>
        <CardContent>
          <form className="grid gap-3 md:grid-cols-2" onSubmit={(event) => void onCost(event)}>
            <Field name="model_id" label={copy.modelId} type="text" />
            <label className="flex flex-col gap-1 text-sm">
              {copy.kind}
              <select
                name="cost_kind"
                className="h-10 rounded-md border bg-background px-3"
                value={costKind}
                onChange={(event) => setCostKind(event.target.value as "chat" | "image" | "video")}
              >
                <option value="chat">Chat</option>
                <option value="image">Image</option>
                <option value="video">Video</option>
              </select>
            </label>
            {costKind === "chat" ? (
              <>
                <Field name="input_rmb" label={copy.input} required={false} />
                <Field name="output_rmb" label={copy.output} required={false} />
                <Field name="cached_rmb" label={copy.cached} required={false} />
              </>
            ) : null}
            {costKind === "image" ? <Field name="image_rmb" label={copy.perImage} /> : null}
            {costKind === "video" ? (
              <>
                <Field name="video_variant_key" label={copy.videoVariant} type="text" />
                <label className="flex flex-col gap-1 text-sm">
                  {copy.videoUnit}
                  <select name="video_unit" className="h-10 rounded-md border bg-background px-3" required>
                    <option value="per_second">{copy.perSecond}</option>
                    <option value="per_request">{copy.perRequest}</option>
                  </select>
                </label>
                <Field name="video_rmb" label={copy.perVideo} />
              </>
            ) : null}
            <label className="flex flex-col gap-1 text-sm">
              {copy.effectiveFrom}
              <Input name="effective_from" type="datetime-local" required />
            </label>
            <label className="flex flex-col gap-1 text-sm">
              {copy.source}
              <select name="source" className="h-10 rounded-md border bg-background px-3" defaultValue="manual">
                <option value="manual">manual</option>
                <option value="invoice">invoice</option>
                <option value="provider_statement">provider_statement</option>
              </select>
            </label>
            <Button type="submit" disabled={busy}>
              {copy.saveCost}
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}

function SummaryCard({ label, value }: { label: string; value: string }) {
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-sm font-medium text-muted-foreground">{label}</CardTitle>
      </CardHeader>
      <CardContent className="font-mono text-lg">{value}</CardContent>
    </Card>
  );
}

function Field({
  name,
  label,
  type = "number",
  defaultValue,
  required = true,
}: {
  name: string;
  label: string;
  type?: string;
  defaultValue?: string;
  required?: boolean;
}) {
  return (
    <label className="flex flex-col gap-1 text-sm">
      <Label htmlFor={name}>{label}</Label>
      <Input id={name} name={name} type={type} step="any" defaultValue={defaultValue} required={required} />
    </label>
  );
}

function unitLabel(unit: string, copy: MarginCopy): string {
  if (unit === "rmb_per_million_tokens") return copy.perMillion;
  if (unit === "rmb_per_second") return copy.perSecondUnit;
  if (unit === "rmb_per_request") return copy.perRequestUnit;
  if (unit === "rmb_per_generation") return copy.perGenerationUnit;
  if (unit === "unspecified") return copy.unspecified;
  return copy.perImageUnit;
}

function alerts(component: AdminMarginQuote["components"][number], copy: MarginCopy): string {
  const parts: string[] = [];
  if (component.cost_pending) parts.push(copy.pendingLabel);
  if (component.price_missing) parts.push(copy.priceMissing);
  if (component.zero_price) parts.push(copy.zeroPrice);
  if (component.negative) parts.push(copy.negativeLabel);
  if (component.unit_mismatch) parts.push(copy.mismatch);
  return parts.join(" · ");
}

function QuoteRows({
  quote,
  copy,
}: {
  quote: AdminMarginQuote;
  copy: MarginCopy;
}) {
  if (quote.unclassified || quote.components.length === 0) {
    return (
      <tr className="border-t">
        <td className="px-3 py-2 font-mono text-xs">{quote.model_id}</td>
        <td className="px-3 py-2">{copy.unclassified}</td>
        <td className="px-3 py-2">—</td>
        <td className="px-3 py-2">—</td>
        <td className="px-3 py-2">—</td>
        <td className="px-3 py-2">—</td>
        <td className="px-3 py-2">—</td>
        <td className="px-3 py-2">{copy.unclassified}</td>
      </tr>
    );
  }
  return (
    <>
      {quote.components.map((component) => (
        <tr key={`${quote.model_id}-${component.key}`} className="border-t">
          <td className="px-3 py-2 font-mono text-xs">
            {quote.model_id}
            <span className="ml-2 text-muted-foreground">{component.key}</span>
          </td>
          <td className="px-3 py-2">{unitLabel(component.unit, copy)}</td>
          <td className="px-3 py-2 font-mono">{money(component.retail_rmb)}</td>
          <td className="px-3 py-2 font-mono">{money(component.cost_rmb)}</td>
          <td className="px-3 py-2 font-mono">{money(component.margin_rmb)}</td>
          <td className="px-3 py-2">{percent(component.margin_rate)}</td>
          <td className="px-3 py-2">{quote.cost_effective_from ?? "—"}</td>
          <td className={`px-3 py-2 ${component.negative ? "text-destructive" : ""}`}>
            {alerts(component, copy)}
          </td>
        </tr>
      ))}
    </>
  );
}
