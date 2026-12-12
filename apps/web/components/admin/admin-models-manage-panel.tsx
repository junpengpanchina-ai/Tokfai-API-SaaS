"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";

import { AdminModelForm } from "@/components/admin/admin-model-form";
import { AdminModelsSummary } from "@/components/admin-models-summary";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  AdminApiError,
  archiveAdminModel,
  bulkAdminModelAction,
  createAdminModel,
  fetchAdminModels,
  fetchUpstreamModelPreview,
  restoreAdminModel,
  syncAdminCatalog,
  updateAdminModel,
  type AdminBulkResult,
  type AdminModelListItem,
  type UpstreamPreviewCounts,
  type UpstreamPreviewItem,
} from "@/lib/admin/client";
import { shouldApplyModelLoad } from "@/lib/admin/model-load-race";
import {
  adminModelToFormValues,
  emptyAdminModelFormValues,
  formValuesToCreateBody,
  formValuesToUpdateBody,
  summarizeAdminModels,
  type AdminModelFormValues,
  type AdminModelStatusFilter,
  type AdminModelTypeFilter,
} from "@/lib/admin/models";
import { formatDateTime } from "@/lib/format";
import { useI18n } from "@/lib/i18n/i18n-provider";

type PanelMode = "list" | "create" | "edit";

const UPSTREAM_IMPORT_CAP = 100;

const EMPTY_UPSTREAM_COUNTS: UpstreamPreviewCounts = {
  upstream_only: 0,
  existing: 0,
  changed: 0,
  local_only: 0,
  invalid: 0,
};

function upstreamOnlyItems(items: UpstreamPreviewItem[]): UpstreamPreviewItem[] {
  return items.filter((item) => item.diff === "upstream_only");
}

function formatBulkMessage(result: AdminBulkResult): string {
  return `成功 ${result.success}，跳过 ${result.skipped}，失败 ${result.failed}`;
}

function formatModelError(error: unknown, t: (key: string) => string) {
  if (error instanceof AdminApiError && error.isSessionExpired) {
    return {
      code: error.code ?? "missing_access_token",
      message: t("admin.common.sessionExpired"),
    };
  }
  if (error instanceof AdminApiError) {
    return {
      code: error.code ?? "unknown_error",
      message: error.message,
    };
  }
  if (error instanceof Error) {
    return { code: "unknown_error", message: error.message };
  }
  return { code: "unknown_error", message: t("admin.models.manage.loadFailed") };
}

export function AdminModelsManagePanel() {
  const { t } = useI18n();
  const [models, setModels] = useState<AdminModelListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [typeFilter, setTypeFilter] = useState<AdminModelTypeFilter>("all");
  const [statusFilter, setStatusFilter] =
    useState<AdminModelStatusFilter>("all");
  const [panelMode, setPanelMode] = useState<PanelMode>("list");
  const [editingModelId, setEditingModelId] = useState<string | null>(null);
  const [formValues, setFormValues] = useState<AdminModelFormValues>(
    emptyAdminModelFormValues()
  );
  const [formError, setFormError] = useState<{
    code: string;
    message: string;
  } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [actionModelId, setActionModelId] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [pageCount, setPageCount] = useState(1);
  const [totalModels, setTotalModels] = useState(0);
  const [selected, setSelected] = useState<string[]>([]);
  const [bulkMessage, setBulkMessage] = useState<string | null>(null);
  const [bulkRunning, setBulkRunning] = useState(false);
  const [previewItems, setPreviewItems] = useState<UpstreamPreviewItem[]>([]);
  const [previewCounts, setPreviewCounts] = useState<UpstreamPreviewCounts | null>(null);
  const [previewPick, setPreviewPick] = useState<string[]>([]);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const loadGeneration = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);

  const loadModels = useCallback(async () => {
    const requestId = ++loadGeneration.current;
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    setLoading(true);
    setLoadError(null);
    try {
      const pageResult = await fetchAdminModels(
        {
          page,
          limit: 50,
          search,
          model_type: typeFilter,
          status: statusFilter,
        },
        { signal: controller.signal }
      );
      if (!shouldApplyModelLoad(loadGeneration.current, requestId)) return;
      setModels(pageResult.data);
      setPageCount(pageResult.pagination.page_count);
      setTotalModels(pageResult.pagination.total);
      setSelected([]);
    } catch (error) {
      if (!shouldApplyModelLoad(loadGeneration.current, requestId)) return;
      setLoadError(formatModelError(error, t).message);
    } finally {
      if (shouldApplyModelLoad(loadGeneration.current, requestId)) {
        setLoading(false);
      }
    }
  }, [page, search, statusFilter, t, typeFilter]);

  useEffect(() => {
    void loadModels();
    return () => {
      loadGeneration.current += 1;
      loadAbortRef.current?.abort();
    };
  }, [loadModels]);

  const summaryStats = useMemo(() => {
    const pageStats = summarizeAdminModels(models);
    return { ...pageStats, total: totalModels };
  }, [models, totalModels]);

  function toggleSelected(id: string) {
    setSelected((current) =>
      current.includes(id) ? current.filter((item) => item !== id) : [...current, id]
    );
  }

  async function runBulk(
    action: "publish" | "unlist" | "disable" | "archive" | "restore"
  ) {
    if (selected.length === 0 || bulkRunning) return;
    const confirmed = window.confirm(
      `确认对 ${selected.length} 个模型执行 ${action}？失败项会保持原状态，不会整批回滚。`
    );
    if (!confirmed) return;
    setBulkRunning(true);
    setBulkMessage("处理中…");
    try {
      const result = await bulkAdminModelAction({
        action,
        ids: selected,
        idempotency_key:
          typeof crypto !== "undefined" && "randomUUID" in crypto
            ? crypto.randomUUID()
            : `bulk-${Date.now()}`,
      });
      setBulkMessage(formatBulkMessage(result));
      await loadModels();
    } catch (error) {
      setBulkMessage(formatModelError(error, t).message);
    } finally {
      setBulkRunning(false);
    }
  }

  async function loadPreview() {
    setPreviewError(null);
    setBulkMessage(null);
    try {
      const preview = await fetchUpstreamModelPreview();
      setPreviewItems(preview.items);
      setPreviewCounts({ ...EMPTY_UPSTREAM_COUNTS, ...preview.counts });
      setPreviewPick([]);
    } catch (error) {
      setPreviewItems([]);
      setPreviewCounts(null);
      setPreviewError(formatModelError(error, t).message);
    }
  }

  async function importPicked() {
    if (previewPick.length === 0 || bulkRunning) return;
    const confirmed = window.confirm(
      `导入 ${previewPick.length} 个上游模型？它们会保持关闭，不会公开，也不会立即计费。`
    );
    if (!confirmed) return;
    setBulkRunning(true);
    setBulkMessage("导入中…");
    try {
      const result = await bulkAdminModelAction({
        action: "import",
        ids: previewPick,
        models: previewPick.map((id) => {
          const item = previewItems.find((row) => row.id === id);
          return {
            id,
            provider: "grsai",
            display_name: item?.display_name?.trim() || id,
            model_type: item?.model_type ?? "other",
          };
        }),
        idempotency_key:
          typeof crypto !== "undefined" && "randomUUID" in crypto
            ? crypto.randomUUID()
            : `import-${Date.now()}`,
      });
      const message = formatBulkMessage(result);
      setBulkMessage(message);
      setPreviewPick([]);
      await Promise.all([loadModels(), loadPreview()]);
      setBulkMessage(message);
    } catch (error) {
      setBulkMessage(formatModelError(error, t).message);
    } finally {
      setBulkRunning(false);
    }
  }

  function openCreateForm() {
    setPanelMode("create");
    setEditingModelId(null);
    setFormValues(emptyAdminModelFormValues());
    setFormError(null);
  }

  function openEditForm(model: AdminModelListItem) {
    setPanelMode("edit");
    setEditingModelId(model.id);
    setFormValues(adminModelToFormValues(model));
    setFormError(null);
  }

  function closeForm() {
    setPanelMode("list");
    setEditingModelId(null);
    setFormError(null);
  }

  async function handleCreateSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSubmitting(true);
    setFormError(null);
    try {
      await createAdminModel(formValuesToCreateBody(formValues));
      closeForm();
      await loadModels();
    } catch (error) {
      setFormError(formatModelError(error, t));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleEditSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editingModelId) return;
    setSubmitting(true);
    setFormError(null);
    try {
      await updateAdminModel(editingModelId, formValuesToUpdateBody(formValues));
      closeForm();
      await loadModels();
    } catch (error) {
      setFormError(formatModelError(error, t));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleArchive(modelId: string) {
    setActionModelId(modelId);
    try {
      await archiveAdminModel(modelId);
      if (editingModelId === modelId) closeForm();
      await loadModels();
    } catch (error) {
      setLoadError(formatModelError(error, t).message);
    } finally {
      setActionModelId(null);
    }
  }

  async function handleRestore(modelId: string) {
    setActionModelId(modelId);
    try {
      await restoreAdminModel(modelId);
      await loadModels();
    } catch (error) {
      setLoadError(formatModelError(error, t).message);
    } finally {
      setActionModelId(null);
    }
  }

  async function handleSyncCatalog() {
    setSyncing(true);
    setSyncMessage(null);
    setLoadError(null);
    try {
      const result = await syncAdminCatalog();
      setSyncMessage(
        t("admin.models.manage.syncSuccess")
          .replace("{models}", String(result.insertedModels.length))
          .replace("{pricing}", String(result.insertedPricing.length))
          .replace("{skipped}", String(result.skipped.length))
      );
      await loadModels();
    } catch (error) {
      setLoadError(formatModelError(error, t).message);
    } finally {
      setSyncing(false);
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <Card className="border-muted bg-muted/30">
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <CardTitle className="text-base">
                {t("admin.models.manage.title")}
              </CardTitle>
              <CardDescription>{t("admin.models.manage.subtitle")}</CardDescription>
            </div>
            <Button type="button" size="sm" onClick={openCreateForm}>
              {t("admin.models.manage.addModel")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={syncing || loading}
              onClick={() => void handleSyncCatalog()}
            >
              {syncing
                ? t("admin.models.manage.syncing")
                : t("admin.models.manage.syncCatalog")}
            </Button>
          </div>
        </CardHeader>
        {syncMessage ? (
          <CardContent className="pt-0">
            <p className="text-sm text-muted-foreground">{syncMessage}</p>
          </CardContent>
        ) : null}
      </Card>

      {loadError ? (
        <Card className="border-destructive/30 bg-destructive/5">
          <CardHeader>
            <CardTitle className="text-base">
              {t("admin.models.manage.loadFailedTitle")}
            </CardTitle>
            <CardDescription>{loadError}</CardDescription>
          </CardHeader>
          <CardContent>
            <Button type="button" variant="outline" size="sm" onClick={() => void loadModels()}>
              {t("admin.common.retry")}
            </Button>
          </CardContent>
        </Card>
      ) : null}

      <AdminModelsSummary
        stats={{
          total: summaryStats.total,
          chat: summaryStats.chat,
          image: summaryStats.image,
          video: summaryStats.video,
          available: summaryStats.available,
          comingSoon: models.filter((m) => m.status === "coming_soon").length,
        }}
      />

      {panelMode === "create" ? (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">
              {t("admin.models.manage.createTitle")}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <AdminModelForm
              mode="create"
              values={formValues}
              onChange={setFormValues}
              onSubmit={handleCreateSubmit}
              onCancel={closeForm}
              submitting={submitting}
              error={formError}
            />
          </CardContent>
        </Card>
      ) : null}

      {panelMode === "edit" ? (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">
              {t("admin.models.manage.editTitle")}
            </CardTitle>
            <CardDescription>{editingModelId}</CardDescription>
          </CardHeader>
          <CardContent>
            <AdminModelForm
              mode="edit"
              values={formValues}
              onChange={setFormValues}
              onSubmit={handleEditSubmit}
              onCancel={closeForm}
              submitting={submitting}
              error={formError}
            />
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t("admin.models.searchFilters")}</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="grid gap-4 md:grid-cols-3">
            <FilterField label={t("admin.models.searchLabel")}>
              <Input
                value={search}
                onChange={(event) => {
                  setSearch(event.target.value);
                  setPage(1);
                }}
                placeholder={t("admin.models.searchPlaceholder")}
                className="font-mono text-xs"
              />
            </FilterField>
            <FilterField label={t("admin.models.filterType")}>
              <NativeSelect
                value={typeFilter}
                onChange={(value) => {
                  setTypeFilter(value as AdminModelTypeFilter);
                  setPage(1);
                }}
                options={[
                  { value: "all", label: t("admin.models.filterAllTypes") },
                  { value: "chat", label: t("admin.models.typeChat") },
                  { value: "image", label: t("admin.models.typeImage") },
                  { value: "video", label: t("admin.models.typeVideo") },
                  { value: "other", label: t("admin.models.manage.typeOther") },
                ]}
              />
            </FilterField>
            <FilterField label={t("admin.models.filterStatus")}>
              <NativeSelect
                value={statusFilter}
                onChange={(value) => {
                  setStatusFilter(value as AdminModelStatusFilter);
                  setPage(1);
                }}
                options={[
                  { value: "all", label: t("admin.models.filterAllStatuses") },
                  { value: "available", label: t("admin.models.statusAvailable") },
                  { value: "hidden", label: "内部可用" },
                  {
                    value: "coming_soon",
                    label: t("admin.models.statusComingSoon"),
                  },
                  { value: "disabled", label: t("admin.models.manage.statusDisabled") },
                  { value: "archived", label: t("admin.models.manage.statusArchived") },
                ]}
              />
            </FilterField>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex flex-row items-start justify-between gap-4">
          <div>
            <CardTitle>{t("admin.models.manage.tableTitle")}</CardTitle>
            <CardDescription>
              {t("admin.models.manage.tableDesc").replace(
                "{count}",
                String(totalModels)
              )}
            </CardDescription>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={loading}
            onClick={() => void loadModels()}
          >
            {loading ? t("admin.common.refreshing") : t("admin.common.refresh")}
          </Button>
        </CardHeader>
        <CardContent className="flex flex-col gap-3 border-b pb-4">
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="outline" disabled={bulkRunning} onClick={() => void loadPreview()}>
              预览上游模型
            </Button>
            {(["publish", "unlist", "disable", "archive", "restore"] as const).map((action) => (
              <Button
                key={action}
                type="button"
                size="sm"
                variant="outline"
                disabled={bulkRunning || selected.length === 0}
                onClick={() => void runBulk(action)}
              >
                {action} ({selected.length})
              </Button>
            ))}
          </div>
          {bulkMessage ? <p className="text-sm text-muted-foreground">{bulkMessage}</p> : null}
          {previewError ? <p className="text-sm text-destructive">{previewError}</p> : null}
          {previewCounts ? (
            <div className="flex flex-wrap gap-2 text-xs">
              <Badge variant="secondary">上游新增 {previewCounts.upstream_only ?? 0}</Badge>
              <Badge variant="outline">已存在 {previewCounts.existing ?? 0}</Badge>
              <Badge variant="warning">资料变化 {previewCounts.changed ?? 0}</Badge>
              <Badge variant="outline">本地独有 {previewCounts.local_only ?? 0}</Badge>
              <Badge variant="destructive">非法 ID {previewCounts.invalid ?? 0}</Badge>
            </div>
          ) : null}
          {previewItems.length > 0 ? (
            <div className="flex flex-col gap-3">
              <p className="text-sm text-muted-foreground">
                新增 {previewCounts?.upstream_only ?? 0} · 已存在 {previewCounts?.existing ?? 0} · 资料变化{" "}
                {previewCounts?.changed ?? 0} · 本地独有 {previewCounts?.local_only ?? 0} · 非法 ID{" "}
                {previewCounts?.invalid ?? 0}
              </p>
              <p className="text-sm text-muted-foreground">
                只导入勾选的新模型，一次最多 {UPSTREAM_IMPORT_CAP} 个。导入后保持关闭，不能调用，也不计费。资料变化和本地独有只提示，不会自动修改。
              </p>
              {upstreamOnlyItems(previewItems).length > 0 ? (
                <div className="flex flex-col gap-2">
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        setPreviewPick(
                          upstreamOnlyItems(previewItems)
                            .slice(0, UPSTREAM_IMPORT_CAP)
                            .map((item) => item.id)
                        )
                      }
                    >
                      全选新模型
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => setPreviewPick([])}
                    >
                      清空选择
                    </Button>
                  </div>
                  <div className="max-h-48 overflow-auto rounded border p-2">
                    {upstreamOnlyItems(previewItems).map((item) => {
                      const checked = previewPick.includes(item.id);
                      const capped = !checked && previewPick.length >= UPSTREAM_IMPORT_CAP;
                      return (
                        <label key={item.id} className="flex items-center gap-2 py-1 text-xs">
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={capped}
                            onChange={() =>
                              setPreviewPick((current) => {
                                if (current.includes(item.id)) {
                                  return current.filter((id) => id !== item.id);
                                }
                                if (current.length >= UPSTREAM_IMPORT_CAP) return current;
                                return [...current, item.id];
                              })
                            }
                          />
                          <span className="font-mono">{item.id}</span>
                          <span>{item.display_name || "未命名"}</span>
                          <span className="text-muted-foreground">{item.model_type ?? "other"}</span>
                        </label>
                      );
                    })}
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    disabled={bulkRunning || previewPick.length === 0}
                    onClick={() => void importPicked()}
                  >
                    导入所选（保持关闭）
                  </Button>
                </div>
              ) : null}
              {previewItems.some((item) => item.diff === "changed") ? (
                <p className="text-sm text-muted-foreground">
                  资料变化：
                  {previewItems
                    .filter((item) => item.diff === "changed")
                    .map((item) => `${item.id}${item.reason ? ` (${item.reason})` : ""}`)
                    .join("，")}
                  。这些模型不会自动更新。
                </p>
              ) : null}
              {previewItems.some((item) => item.diff === "local_only") ? (
                <p className="text-sm text-muted-foreground">
                  本地独有：
                  {previewItems
                    .filter((item) => item.diff === "local_only")
                    .map((item) => item.id)
                    .join("，")}
                  。这不是上游下架，不会自动处理。
                </p>
              ) : null}
            </div>
          ) : null}
        </CardContent>
        <CardContent>
          {loading ? (
            <p className="text-sm text-muted-foreground">
              {t("admin.models.manage.loading")}
            </p>
          ) : models.length > 0 ? (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[64rem] text-sm">
                <thead>
                  <tr className="border-b text-left text-xs uppercase tracking-wider text-muted-foreground">
                    <th className="py-2 pr-4 font-medium">选择</th>
                    <th className="py-2 pr-4 font-medium">{t("admin.models.tableModelName")}</th>
                    <th className="py-2 pr-4 font-medium">{t("admin.models.tableModelId")}</th>
                    <th className="py-2 pr-4 font-medium">{t("admin.models.tableType")}</th>
                    <th className="py-2 pr-4 font-medium">{t("admin.models.tableStatus")}</th>
                    <th className="py-2 pr-4 font-medium">{t("admin.models.manage.tableUpdated")}</th>
                    <th className="py-2 pr-4 font-medium">{t("admin.users.actions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {models.map((model) => (
                    <tr key={model.id} className="border-b align-top last:border-0">
                      <td className="py-3 pr-4">
                        <input
                          type="checkbox"
                          checked={selected.includes(model.id)}
                          onChange={() => toggleSelected(model.id)}
                          aria-label={model.id}
                        />
                      </td>
                      <td className="py-3 pr-4 font-medium">
                        {model.display_name ?? "—"}
                      </td>
                      <td className="py-3 pr-4">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-xs text-muted-foreground">
                            {model.id}
                          </span>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => {
                              void navigator.clipboard.writeText(model.id).catch(
                                () => undefined
                              );
                            }}
                          >
                            {t("admin.models.copyModelId")}
                          </Button>
                        </div>
                      </td>
                      <td className="py-3 pr-4">{model.model_type ?? "—"}</td>
                      <td className="py-3 pr-4">
                        <StatusBadge status={model.status} t={t} />
                      </td>
                      <td className="py-3 pr-4 text-muted-foreground">
                        {formatDateTime(model.updated_at)}
                      </td>
                      <td className="py-3 pr-4">
                        <div className="flex flex-wrap gap-2">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => openEditForm(model)}
                          >
                            {t("admin.models.manage.edit")}
                          </Button>
                          {model.status === "archived" ||
                          (!model.enabled && !model.visible) ? (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={actionModelId === model.id}
                              onClick={() => void handleRestore(model.id)}
                            >
                              {t("admin.models.manage.restore")}
                            </Button>
                          ) : (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={actionModelId === model.id}
                              onClick={() => void handleArchive(model.id)}
                            >
                              {t("admin.models.manage.archive")}
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="rounded-md border border-dashed py-10 text-center text-sm text-muted-foreground">
              {t("admin.models.emptyFilters")}
            </div>
          )}
          <div className="mt-4 flex items-center justify-between gap-3 text-sm">
            <span className="text-muted-foreground">
              第 {page} / {pageCount} 页，每页 50 条
            </span>
            <div className="flex gap-2">
              <Button type="button" size="sm" variant="outline" disabled={page <= 1 || loading} onClick={() => setPage((current) => Math.max(1, current - 1))}>
                上一页
              </Button>
              <Button type="button" size="sm" variant="outline" disabled={page >= pageCount || loading} onClick={() => setPage((current) => current + 1)}>
                下一页
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

function StatusBadge({
  status,
  t,
}: {
  status: AdminModelListItem["status"];
  t: (key: string) => string;
}) {
  if (status === "available") {
    return <Badge variant="success">{t("admin.models.statusAvailable")}</Badge>;
  }
  if (status === "hidden") {
    return <Badge variant="secondary">内部可用</Badge>;
  }
  if (status === "coming_soon") {
    return <Badge variant="warning">{t("admin.models.statusComingSoon")}</Badge>;
  }
  if (status === "disabled") {
    return <Badge variant="secondary">{t("admin.models.manage.statusDisabled")}</Badge>;
  }
  return <Badge variant="outline">{t("admin.models.manage.statusArchived")}</Badge>;
}

function FilterField({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <label className="flex flex-col gap-2 text-sm">
      <span className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
        {label}
      </span>
      {children}
    </label>
  );
}

function NativeSelect({
  value,
  onChange,
  options,
}: {
  value: string;
  onChange: (value: string) => void;
  options: { value: string; label: string }[];
}) {
  return (
    <select
      value={value}
      onChange={(event) => onChange(event.target.value)}
      className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
    >
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  );
}
