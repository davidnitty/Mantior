/**
 * The executive layer of Ripplefix: what a migration is worth to the business.
 *
 * Two numbers, both computed from inputs Ripplefix actually observed:
 *
 *  - the **migration risk score** (0-100): how urgent this migration is for
 *    the API provider. It is built from blast radius (how many consumer
 *    repositories still call the changed API), call-site count, the volume of
 *    breaking changes, the work still left for a human, and the fixer's
 *    confidence;
 *  - the **migration tax avoided**: the engineering time and money the
 *    provider does not spend migrating consumers by hand.
 *
 * The assumptions (hours per repository, hourly engineer cost, currency) are
 * configuration, not constants: the `economics` block of `ripplefix.yaml`.
 *
 * Two honesty rules this module obeys:
 *
 *  1. only measured inputs are scored. Inputs Ripplefix does not have (runtime
 *     traffic, test coverage of the affected call sites) are listed as "not
 *     factored" instead of silently counting as zero;
 *  2. the saving is an estimate of time avoided *if the pull request is
 *     merged* - never money already saved.
 */

/** The assumptions behind the migration tax estimate. */
export interface MigrationTaxAssumptions {
  /** Hours one engineer needs to migrate one consumer repository by hand. */
  estimatedHoursPerFix: number;
  /** Fully-loaded hourly cost of one engineer, expressed in `currency`. */
  engineerHourlyCost: number;
  /** ISO 4217 currency code of `engineerHourlyCost`. */
  currency: string;
}

/** The assumptions used when `ripplefix.yaml` does not override them. */
export const DEFAULT_MIGRATION_TAX_ASSUMPTIONS: MigrationTaxAssumptions = {
  estimatedHoursPerFix: 4,
  engineerHourlyCost: 100,
  currency: 'USD',
};

/** What a migration is worth, in engineering time and money. */
export interface MigrationTaxEstimate {
  /** Consumer repositories the estimate covers. */
  repositories: number;
  /** Estimated engineering hours avoided, if the migrations are merged. */
  hours: number;
  /** Estimated engineering cost avoided, in `currency`. */
  cost: number;
  /** Currency of `cost`. */
  currency: string;
  /** The assumptions the estimate was computed with. */
  assumptions: MigrationTaxAssumptions;
}

/**
 * Compute the migration tax avoided by migrating `repositories` consumers.
 *
 * The estimate is deliberately coarse: it says "a migration of this size is
 * worth this many hours", never "we saved this much money".
 */
export function estimateMigrationTax(
  repositories: number,
  assumptions: MigrationTaxAssumptions = DEFAULT_MIGRATION_TAX_ASSUMPTIONS,
): MigrationTaxEstimate {
  const repos = Number.isFinite(repositories) ? Math.max(0, Math.trunc(repositories)) : 0;
  const hours = repos * assumptions.estimatedHoursPerFix;
  const cost = hours * assumptions.engineerHourlyCost;
  return {
    repositories: repos,
    hours,
    cost,
    currency: assumptions.currency,
    assumptions,
  };
}

/** The band a migration risk score falls into. */
export type MigrationRiskBand = 'critical' | 'high' | 'medium' | 'low';

/** The inputs the migration risk score is computed from. */
export interface MigrationRiskInputs {
  /** Consumer repositories that still call the changed API. */
  affectedRepositories: number;
  /** Call sites the scanner found across those repositories. */
  callSites: number;
  /** Breaking changes this migration carries. */
  breakingChanges: number;
  /** Risky (behaviour-changing but non-breaking) changes. */
  riskyChanges: number;
  /** Changes the gate refused to automate - a human still has to do them. */
  manualInterventions: number;
  /** Mean fixer confidence across the changes (0-100). */
  meanConfidence: number;
  /** True when a required validation step failed. */
  validationFailed?: boolean;
}

/** One contribution to the score, with the measured value behind it. */
export interface MigrationRiskFactor {
  /** Short name of the factor. */
  label: string;
  /** The measured value the points came from. */
  detail: string;
  /** Points this factor contributed. */
  points: number;
}

/** The migration risk score and the factors behind it. */
export interface MigrationRiskScore {
  /** 0-100; higher means "look at this migration first". */
  score: number;
  /** The band the score falls into. */
  band: MigrationRiskBand;
  /** The factors, biggest contributor first. */
  factors: MigrationRiskFactor[];
  /**
   * Inputs Ripplefix does not have. They are stated so a missing factor is
   * never read as a measured zero.
   */
  notFactored: string[];
}

/**
 * Inputs the score does not use yet. They belong on the list, not in the
 * arithmetic: Ripplefix has no runtime telemetry and does not measure the test
 * coverage of the call sites it finds.
 */
const NOT_FACTORED: string[] = [
  'runtime traffic (Ripplefix has no telemetry)',
  'test coverage of the affected call sites',
  'deprecation deadline and release window',
];

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Compute the migration risk score from measured inputs only.
 *
 * The weights are deliberately simple and additive so the pull request can
 * show exactly where every point came from.
 */
export function computeMigrationRiskScore(inputs: MigrationRiskInputs): MigrationRiskScore {
  const factors: MigrationRiskFactor[] = [];

  const affected = Math.trunc(inputs.affectedRepositories);
  factors.push({
    label: 'Blast radius',
    detail: `${affected} consumer repositories still call the changed API`,
    points: clamp(affected * 6, 0, 30),
  });

  const callSites = Math.trunc(inputs.callSites);
  factors.push({
    label: 'Call sites',
    detail: `${callSites} call sites found in those repositories`,
    points: clamp(callSites * 2, 0, 20),
  });

  const breaking = Math.trunc(inputs.breakingChanges);
  factors.push({
    label: 'Breaking volume',
    detail: `${breaking} breaking change(s) in this release`,
    points: clamp(breaking * 4, 0, 20),
  });

  const risky = Math.trunc(inputs.riskyChanges);
  factors.push({
    label: 'Risky volume',
    detail: `${risky} risky change(s) in this release`,
    points: clamp(risky * 2, 0, 10),
  });

  const manual = Math.trunc(inputs.manualInterventions);
  factors.push({
    label: 'Human work left',
    detail: `${manual} change(s) still need a human`,
    points: clamp(manual * 5, 0, 15),
  });

  const confidence = clamp(inputs.meanConfidence, 0, 100);
  factors.push({
    label: 'Fixer confidence',
    detail: `mean fixer confidence ${Math.round(confidence)}%`,
    points: Math.round(((100 - confidence) / 100) * 15),
  });

  if (inputs.validationFailed === true) {
    factors.push({
      label: 'Validation',
      detail: 'a required validation step failed',
      points: 10,
    });
  }

  const score = clamp(
    factors.reduce((total, factor) => total + factor.points, 0),
    0,
    100,
  );

  const band: MigrationRiskBand =
    score >= 75 ? 'critical' : score >= 50 ? 'high' : score >= 25 ? 'medium' : 'low';

  return {
    score,
    band,
    factors: [...factors].sort((a, b) => b.points - a.points),
    notFactored: [...NOT_FACTORED],
  };
}

/**
 * The executive layer of a run: how urgent the migration is and what it is
 * worth. Both halves are computed from measured inputs only.
 */
export interface ExecutiveSummary {
  /** 0-100 risk score with the factors behind it. */
  risk: MigrationRiskScore;
  /** The estimated engineering time and cost the run avoids. */
  tax: MigrationTaxEstimate;
}

/** The `economics` block of `ripplefix.yaml`, as far as this module needs it. */
export interface EconomicsConfig {
  estimated_hours_per_fix?: number;
  engineer_hourly_cost?: number;
  currency?: string;
}

/** Read the migration tax assumptions out of a config, falling back to the defaults. */
export function migrationTaxAssumptions(config?: EconomicsConfig): MigrationTaxAssumptions {
  return {
    estimatedHoursPerFix:
      config?.estimated_hours_per_fix ?? DEFAULT_MIGRATION_TAX_ASSUMPTIONS.estimatedHoursPerFix,
    engineerHourlyCost:
      config?.engineer_hourly_cost ?? DEFAULT_MIGRATION_TAX_ASSUMPTIONS.engineerHourlyCost,
    currency: config?.currency ?? DEFAULT_MIGRATION_TAX_ASSUMPTIONS.currency,
  };
}

/** Format hours for humans: 56 -> "56 h", 12.5 -> "12.5 h". */
export function formatHours(hours: number): string {
  const rounded = Math.round(hours * 10) / 10;
  return `${rounded} h`;
}

/** Format a cost with its currency: 5600 USD -> "$5,600 USD". */
export function formatCost(cost: number, currency: string): string {
  const rounded = Math.round(cost);
  try {
    const formatted = new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency,
      maximumFractionDigits: 0,
    }).format(rounded);
    return `${formatted} ${currency}`;
  } catch {
    // An unknown currency code must not break the report.
    return `${rounded.toLocaleString('en-US')} ${currency}`;
  }
}
