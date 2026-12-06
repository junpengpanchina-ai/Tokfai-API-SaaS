/** True only for the newest admin model-list request. */
export function shouldApplyModelLoad(latestRequestId: number, requestId: number): boolean {
  return latestRequestId === requestId;
}

export function nextModelLoadRequestId(latestRequestId: number): number {
  return latestRequestId + 1;
}
