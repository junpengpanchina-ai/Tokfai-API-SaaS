import { ApiError } from "../errors.js";
import { supabase } from "../supabase.js";
import type { VideoGenerationTaskRow } from "./types.js";

export async function loadOwnedVideoTask(args: {
  requestId: string;
  userId: string;
}): Promise<VideoGenerationTaskRow> {
  const { data, error } = await supabase()
    .from("video_generation_tasks")
    .select("*")
    .eq("request_id", args.requestId)
    .eq("user_id", args.userId)
    .maybeSingle();

  if (error) {
    throw ApiError.internal(
      `Failed to load video task: ${error.message}`,
      "video_task_load_failed"
    );
  }

  if (!data) {
    throw ApiError.notFound("Video generation not found.", "not_found");
  }

  return data as VideoGenerationTaskRow;
}

export async function loadVideoTaskByRequestId(
  requestId: string
): Promise<VideoGenerationTaskRow | null> {
  const { data, error } = await supabase()
    .from("video_generation_tasks")
    .select("*")
    .eq("request_id", requestId)
    .maybeSingle();

  if (error || !data) return null;
  return data as VideoGenerationTaskRow;
}

export async function markVideoTaskProcessing(args: {
  requestId: string;
  upstreamTaskId: string;
  upstreamStatus?: string | null;
}): Promise<VideoGenerationTaskRow> {
  const { data, error } = await supabase()
    .from("video_generation_tasks")
    .update({
      status: "processing",
      upstream_task_id: args.upstreamTaskId,
      upstream_status: args.upstreamStatus ?? "processing",
      updated_at: new Date().toISOString(),
    })
    .eq("request_id", args.requestId)
    .select("*")
    .single();

  if (error || !data) {
    throw ApiError.internal(
      `Failed to mark video task processing: ${error?.message ?? "unknown"}`,
      "video_task_update_failed"
    );
  }

  return data as VideoGenerationTaskRow;
}
