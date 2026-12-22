import type { Request } from '@playwright/test';

/** A job the interface submitted. Tests check only the fields they care about. */
export interface SubmittedJob {
  kind: string;
  mode?: string;
  max_accounts?: { server: string; client: string };
  [field: string]: unknown;
}

/** Body of a POST /api/jobs request caught by a route. */
export const jobBody = (request: Request) => request.postDataJSON() as SubmittedJob;
