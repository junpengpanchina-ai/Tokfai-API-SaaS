import { unstable_noStore as noStore } from "next/cache";
import { redirect } from "next/navigation";

import { AdminMarginPanel } from "@/components/admin/admin-margin-panel";
import type { AdminMarginDashboard } from "@/lib/admin/client";
import { fetchDmitAdmin, toAdminDebug } from "@/lib/admin/server";
import { getDmitBaseUrl } from "@/lib/dmit/server";
import { createClient } from "@/lib/supabase/server";

export const metadata = {
  title: "Admin — Purchase & margin",
};

export const dynamic = "force-dynamic";

const EMPTY_DASHBOARD: AdminMarginDashboard = {
  summary: {
    provider: "grsai",
    cumulative_purchase_rmb: 0,
    weighted_unit_cost_rmb: null,
    models_with_cost: 0,
    models_cost_pending: 0,
    negative_margin_models: 0,
    economics_scope: "unit",
    revenue_rmb: null,
  },
  purchases: [],
  quotes: [],
};

export default async function AdminMarginPage() {
  noStore();
  const supabase = createClient();
  if (!supabase) {
    redirect("/login?redirect=/admin/margin");
  }
  const dmitBaseUrl = getDmitBaseUrl();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    redirect("/login?redirect=/admin/margin");
  }
  const {
    data: { session },
  } = await supabase.auth.getSession();
  const accessToken = session?.access_token;
  if (!session || !accessToken) {
    redirect("/login?redirect=/admin/margin");
  }

  let dashboard = EMPTY_DASHBOARD;
  let debug = null;
  try {
    const body = await fetchDmitAdmin<{ data?: AdminMarginDashboard }>(
      `${dmitBaseUrl}/admin/margin`,
      accessToken
    );
    if (body.data) dashboard = body.data;
  } catch (error) {
    debug = toAdminDebug(error, {
      dmitBaseUrl,
      hasAccessToken: true,
      userEmail: user.email ?? null,
    });
  }

  return <AdminMarginPanel dashboard={dashboard} debug={debug} />;
}
