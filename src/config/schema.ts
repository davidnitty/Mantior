import { z } from 'zod';

/**
 * The platform kinds a `consumers[].platform` field can take. The string
 * values match `PlatformKind` in `src/platforms/platform.ts`.
 */
const PLATFORM_KINDS = ['github', 'gitlab', 'bitbucket', 'azuredevops'] as const;

/**
 * The Zod schema for a Ripplefix config file (`ripplefix.yaml`).
 *
 * This is the single source of truth for the shape of the config:
 * - `ripplefix validate` reports structured errors against it;
 * - the config watcher validates on every reload and keeps the last good
 *   config when an edit is invalid, so an in-progress save never crashes a
 *   long-running daemon;
 * - the inferred TypeScript type (`RipplefixConfigSchema`) replaces the
 *   hand-rolled interfaces in `src/config/loader.ts`.
 *
 * Environment interpolation (`${VAR}`) runs before validation; this schema
 * only sees the post-interpolation values.
 */
export const RipplefixConfigSchema = z
  .object({
    api: z.object({
      name: z.string().min(1),
      protocol: z.enum(['rest', 'graphql']).optional(),
      spec: z.string().min(1),
      reference_url: z.string().min(1),
    }),
    consumers: z
      .array(
        z.object({
          repo: z.string().min(1),
          branch: z.string().min(1).default('main'),
          language: z.string().min(1).default('typescript'),
          platform: z.enum(PLATFORM_KINDS).optional(),
        }),
      )
      .default([]),
    security: z
      .object({
        github_token: z.string().optional(),
        gitlab_token: z.string().optional(),
        bitbucket_token: z.string().optional(),
        azure_devops_token: z.string().optional(),
        bitbucket_username: z.string().optional(),
        platform_tokens: z.record(z.string(), z.string()).optional(),
        github_base_url: z.string().optional(),
        gitlab_base_url: z.string().optional(),
        azure_devops_base_url: z.string().optional(),
      })
      .default({}),
    rules: z
      .object({
        auto_pr: z.boolean().default(true),
        default_reviewer: z.string().optional(),
        pr_labels: z.array(z.string()).default(['dependencies', 'ripplefix']),
      })
      .default({}),
    mappings: z
      .array(
        z.object({
          old_path: z.string().min(1),
          new_path: z.string().min(1),
          transform: z.string().optional(),
        }),
      )
      .default([]),
    notifications: z.object({ slack_webhook: z.string().optional() }).default({}),
    economics: z
      .object({
        estimated_hours_per_fix: z.number().nonnegative().default(4),
        engineer_hourly_cost: z.number().nonnegative().default(100),
        currency: z.string().min(1).default('USD'),
      })
      .optional(),
    validation: z
      .object({
        enabled: z.boolean().default(true),
        package_manager: z.string().default('auto'),
        steps: z
          .array(
            z.object({
              name: z.string().min(1),
              command: z.string().min(1),
              allow_network: z.boolean().default(false),
              timeout: z.number().int().positive().default(300),
              required: z.boolean().default(true),
              parser: z.string().optional(),
            }),
          )
          .default([]),
      })
      .optional(),
    verification: z
      .object({
        issue_tracking: z.boolean().default(true),
      })
      .optional(),
  })
  .strict();

/** The Ripplefix config, as parsed by {@link RipplefixConfigSchema}. */
export type ParsedRipplefixConfig = z.infer<typeof RipplefixConfigSchema>;

/** A single validation step, as described by `validation.steps[]`. */
export type ValidationStepConfig = ParsedRipplefixConfig['validation'] extends
  { steps: Array<infer S> } | undefined
  ? S
  : never;

/**
 * One structured error from the config schema, with the dotted path of the
 * failing field. The `ripplefix validate` command turns these into the
 * `path -> message` lines it prints.
 */
export interface ConfigSchemaError {
  path: string;
  message: string;
}

/**
 * Validate a config document. Returns the parsed config or, on failure, a
 * flat list of structured errors.
 */
export function validateConfig(
  document: unknown,
): { ok: true; config: ParsedRipplefixConfig } | { ok: false; errors: ConfigSchemaError[] } {
  const result = RipplefixConfigSchema.safeParse(document);
  if (result.success) {
    return { ok: true, config: result.data };
  }
  return {
    ok: false,
    errors: result.error.issues.map(issue => ({
      path: issue.path.length === 0 ? '(root)' : issue.path.join('.'),
      message: issue.message,
    })),
  };
}
