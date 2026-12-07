"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";

import { AdminDebugCard } from "@/components/admin/admin-debug-card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  AdminApiError,
  createAdminVideoVariant,
  resolveAdminVideoJob,
  updateAdminVideoVariant,
  type AdminVideoDashboard,
} from "@/lib/admin/client";
import type { AdminDebug } from "@/lib/admin/server";

const COPY = {
  en: {
    title: "Video specifications",
    route: "Customer route",
    upstream: "Upstream configured",
    on: "on",
    off: "off",
    yes: "yes",
    no: "no",
    success: "Recent success",
    processing: "Processing backlog",
    review: "Manual review",
    model: "Model",
    resolution: "Resolution",
    unit: "Sale unit",
    points: "Points",
    rmb: "CNY reference",
    cost: "Upstream cost",
    margin: "Unit margin",
    rate: "Margin rate",
    enabled: "Enabled",
    save: "Save price",
    disable: "Disable",
    enable: "Enable",
    add: "Add disabled specification",
    pending: "成本待补录",
  },
  zh: {
    title: "视频规格",
    route: "客户路由",
    upstream: "上游已配置",
    on: "开启",
    off: "关闭",
    yes: "是",
    no: "否",
    success: "近期成功率",
    processing: "处理中积压",
    review: "人工复核",
    model: "模型",
    resolution: "分辨率",
    unit: "计费单位",
    points: "售价积分",
    rmb: "人民币参考",
    cost: "上游成本",
    margin: "单位毛利",
    rate: "毛利率",
    enabled: "启用",
    save: "保存售价",
    disable: "停用",
    enable: "启用",
    add: "新增停用规格",
    pending: "成本待补录",
  },
} as const;

export function AdminVideoPanel({ initial, debug }: { initial: AdminVideoDashboard; debug: AdminDebug | null }) {
  const copy = COPY.zh;
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [modelId, setModelId] = useState("minimax-h3");
  const [resolution, setResolution] = useState("480p");
  const [unit, setUnit] = useState<"per_second" | "per_request">("per_second");
  const [points, setPoints] = useState("500");

  async function savePrice(id: string, event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setError(null);
    try {
      await updateAdminVideoVariant(id, { sale_points_per_unit: Number(form.get("points")) });
      router.refresh();
    } catch (caught) {
      setError(caught instanceof AdminApiError ? caught.message : "保存失败");
    }
  }

  async function toggle(id: string, enabled: boolean) {
    setError(null);
    try {
      await updateAdminVideoVariant(id, { enabled: !enabled });
      router.refresh();
    } catch (caught) {
      setError(caught instanceof AdminApiError ? caught.message : "更新失败");
    }
  }

  async function addVariant(event: FormEvent) {
    event.preventDefault();
    setError(null);
    try {
      await createAdminVideoVariant({
        model_id: modelId,
        resolution,
        sale_unit: unit,
        sale_points_per_unit: Number(points),
        variant_key: resolution,
      });
      router.refresh();
    } catch (caught) {
      setError(caught instanceof AdminApiError ? caught.message : "新增失败");
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">{copy.title}</h1>
        <p className="text-sm text-muted-foreground">
          {copy.route}: {initial.route_enabled ? copy.on : copy.off} · {copy.upstream}: {initial.upstream_configured ? copy.yes : copy.no}
        </p>
      </div>
      <div className="grid gap-3 md:grid-cols-3">
        <Card><CardHeader><CardTitle>{copy.success}</CardTitle></CardHeader><CardContent>{initial.summary.success_rate == null ? "—" : `${Math.round(initial.summary.success_rate * 100)}%`}</CardContent></Card>
        <Card><CardHeader><CardTitle>{copy.processing}</CardTitle></CardHeader><CardContent>{initial.summary.processing}</CardContent></Card>
        <Card><CardHeader><CardTitle>{copy.review}</CardTitle></CardHeader><CardContent>{initial.summary.manual_review}</CardContent></Card>
      </div>
      {initial.summary.failure_reasons.length > 0 && (
        <p className="text-sm text-muted-foreground">{initial.summary.failure_reasons.map((row) => `${row.code} ${row.count}`).join(" · ")}</p>
      )}
      {error && <p className="text-sm text-destructive">{error}</p>}
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b text-left">
              <th>{copy.model}</th><th>{copy.resolution}</th><th>{copy.unit}</th><th>{copy.points}</th><th>成本</th><th>积分/元</th><th>保守收入</th><th>保守毛利</th><th>毛利率</th><th>最低积分</th><th>建议积分</th><th>可启用</th><th>{copy.enabled}</th>
            </tr>
          </thead>
          <tbody>
            {initial.variants.map((variant) => (
              <tr key={variant.id} className="border-b">
                <td>{variant.model_id}</td>
                <td>{variant.resolution}</td>
                <td>{variant.sale_unit}</td>
                <td>
                  <form className="flex gap-2" onSubmit={(event) => void savePrice(variant.id, event)}>
                    <Input name="points" defaultValue={String(variant.sale_points_per_unit)} className="w-28" />
                    <Button type="submit" size="sm">{copy.save}</Button>
                  </form>
                </td>
                <td>{variant.upstream_cost_rmb ?? "—"}</td>
                <td>{variant.max_active_points_per_rmb ?? "—"}</td>
                <td>{variant.floor_revenue_rmb ?? "—"}</td>
                <td>{variant.floor_gross_profit_rmb ?? "—"}</td>
                <td>{variant.floor_gross_margin == null ? "—" : `${Math.round(variant.floor_gross_margin * 100)}%`}</td>
                <td>{variant.min_safe_sale_points ?? "—"}</td>
                <td>{variant.suggested_sale_points ?? "—"}</td>
                <td>{variant.allow_enable ? "是" : variant.blocks.join(", ")}</td>
                <td>
                  <Badge variant={variant.enabled ? "default" : "secondary"}>{variant.enabled ? copy.on : copy.off}</Badge>
                  <Button type="button" size="sm" variant="ghost" onClick={() => void toggle(variant.id, variant.enabled)}>
                    {variant.enabled ? copy.disable : copy.enable}
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="space-y-2">
        {initial.jobs.map((job) => (
          <div key={job.id} className="flex flex-wrap items-center gap-2 text-sm">
            <span>{job.model_id}</span>
            <Badge variant="secondary">{job.status}</Badge>
            <span>{job.reserved_points}</span>
            <span>{job.error_code ?? ""}</span>
            {job.status === "manual_review" && (
              <Button type="button" size="sm" variant="outline" onClick={() => void resolveAdminVideoJob(job.id, "refund").then(() => router.refresh()).catch((caught) => setError(caught instanceof AdminApiError ? caught.message : "退款失败"))}>
                人工退款
              </Button>
            )}
          </div>
        ))}
      </div>
      <form className="grid gap-3 md:grid-cols-5" onSubmit={(event) => void addVariant(event)}>
        <div><Label>Model</Label><Input value={modelId} onChange={(event) => setModelId(event.target.value)} /></div>
        <div><Label>Resolution</Label><Input value={resolution} onChange={(event) => setResolution(event.target.value)} /></div>
        <div><Label>Unit</Label><Input value={unit} onChange={(event) => setUnit(event.target.value === "per_request" ? "per_request" : "per_second")} /></div>
        <div><Label>Points</Label><Input value={points} onChange={(event) => setPoints(event.target.value)} /></div>
        <Button type="submit" className="self-end">{copy.add}</Button>
      </form>
      {debug ? <AdminDebugCard debug={debug} /> : null}
    </div>
  );
}
