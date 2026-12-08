import { unstable_noStore as noStore } from "next/cache";
import { redirect } from "next/navigation";

import { AdminVideoPanel } from "@/components/admin/admin-video-panel";
import type { AdminVideoDashboard } from "@/lib/admin/client";
import { fetchDmitAdmin, toAdminDebug } from "@/lib/admin/server";
import { getDmitBaseUrl } from "@/lib/dmit/server";
import { createClient } from "@/lib/supabase/server";

export const metadata = { title: "Admin — Video" };
export const dynamic = "force-dynamic";

const EMPTY: AdminVideoDashboard = {
  route_enabled: false,
  upstream_configured: false,
  target_gross_margin: 0.3,
  max_active_points_per_rmb: null,
  smoke_passed: false,
  billing_consistency_clear: false,
  summary: { success_rate: null, processing: 0, manual_review: 0, failure_reasons: [] },
  models: [],
  variants: [],
  jobs: [],
};

export default async function AdminVideoPage() {
  noStore();
  const supabase = createClient();
  if (!supabase) redirect("/login?redirect=/admin/video");
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login?redirect=/admin/video");
  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session?.access_token) redirect("/login?redirect=/admin/video");

  let dashboard = EMPTY;
  let debug = null;
  try {
    const body = await fetchDmitAdmin<{ data?: AdminVideoDashboard }>(
      `${getDmitBaseUrl()}/admin/video`,
      session.access_token
    );
    if (body.data) dashboard = body.data;
  } catch (error) {
    debug = toAdminDebug(error, {
      dmitBaseUrl: getDmitBaseUrl(),
      hasAccessToken: true,
      userEmail: user.email ?? null,
    });
  }
  return <AdminVideoPanel initial={dashboard} debug={debug} />;
}
