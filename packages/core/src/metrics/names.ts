export const METRIC_NAMES = [
  'files_by_category',
  'sessions_per_day',
  'session_duration',
  'outcome_rates',
  'tool_calls',
  'error_and_retry_rates',
  'token_usage_and_cost',
  'artifacts_per_session',
  'activity_per_workspace',
  'adapter_coverage',
] as const;

export type MetricName = (typeof METRIC_NAMES)[number];
