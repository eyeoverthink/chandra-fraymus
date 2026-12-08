/** Clamp a jobs-list query param for GET /api/studio/create/jobs. */
export function jobsListLimit(val) {
  return Math.min(100, Math.max(1, parseInt(val, 10) || 40));
}
