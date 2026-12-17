import { describe, expect, it } from '@jest/globals';

import {
  computeMigrationRiskScore,
  DEFAULT_MIGRATION_TAX_ASSUMPTIONS,
  estimateMigrationTax,
  formatCost,
  formatHours,
  migrationTaxAssumptions,
} from '../migration-tax';

describe('estimateMigrationTax', () => {
  it('multiplies repositories with the configured hours and cost', () => {
    const estimate = estimateMigrationTax(14);

    expect(estimate.repositories).toBe(14);
    expect(estimate.hours).toBe(56);
    expect(estimate.cost).toBe(5600);
    expect(estimate.currency).toBe('USD');
  });

  it('honours the configured assumptions', () => {
    const estimate = estimateMigrationTax(3, {
      estimatedHoursPerFix: 2,
      engineerHourlyCost: 50,
      currency: 'EUR',
    });

    expect(estimate.hours).toBe(6);
    expect(estimate.cost).toBe(300);
    expect(estimate.currency).toBe('EUR');
  });

  it('never returns a negative estimate', () => {
    const estimate = estimateMigrationTax(-5);

    expect(estimate.repositories).toBe(0);
    expect(estimate.hours).toBe(0);
    expect(estimate.cost).toBe(0);
  });
});

describe('migrationTaxAssumptions', () => {
  it('falls back to the documented defaults', () => {
    expect(migrationTaxAssumptions()).toEqual(DEFAULT_MIGRATION_TAX_ASSUMPTIONS);
    expect(migrationTaxAssumptions({}).estimatedHoursPerFix).toBe(4);
  });

  it('reads the values from the config', () => {
    const assumptions = migrationTaxAssumptions({
      estimated_hours_per_fix: 8,
      engineer_hourly_cost: 120,
      currency: 'GBP',
    });

    expect(assumptions.estimatedHoursPerFix).toBe(8);
    expect(assumptions.engineerHourlyCost).toBe(120);
    expect(assumptions.currency).toBe('GBP');
  });
});

describe('computeMigrationRiskScore', () => {
  it('scores a wide blast radius above a narrow one', () => {
    const wide = computeMigrationRiskScore({
      affectedRepositories: 14,
      callSites: 89,
      breakingChanges: 6,
      riskyChanges: 2,
      manualInterventions: 0,
      meanConfidence: 95,
    });
    const narrow = computeMigrationRiskScore({
      affectedRepositories: 1,
      callSites: 1,
      breakingChanges: 1,
      riskyChanges: 0,
      manualInterventions: 0,
      meanConfidence: 100,
    });

    expect(wide.score).toBeGreaterThan(narrow.score);
    expect(narrow.band).toBe('low');
  });

  it('reports the measured value behind every factor', () => {
    const score = computeMigrationRiskScore({
      affectedRepositories: 14,
      callSites: 89,
      breakingChanges: 6,
      riskyChanges: 2,
      manualInterventions: 3,
      meanConfidence: 80,
      validationFailed: true,
    });

    const blastRadius = score.factors.find(factor => factor.label === 'Blast radius');
    expect(blastRadius?.detail).toContain('14');
    expect(blastRadius?.points).toBe(30);
    expect(score.factors.some(factor => factor.label === 'Validation')).toBe(true);
  });

  it('states the inputs it does not have', () => {
    const score = computeMigrationRiskScore({
      affectedRepositories: 0,
      callSites: 0,
      breakingChanges: 0,
      riskyChanges: 0,
      manualInterventions: 0,
      meanConfidence: 100,
    });

    expect(score.notFactored.length).toBeGreaterThan(0);
    expect(score.notFactored.join(' ')).toContain('runtime traffic');
  });

  it('keeps the score inside 0-100', () => {
    const score = computeMigrationRiskScore({
      affectedRepositories: 500,
      callSites: 5000,
      breakingChanges: 200,
      riskyChanges: 200,
      manualInterventions: 200,
      meanConfidence: 0,
      validationFailed: true,
    });

    expect(score.score).toBe(100);
    expect(score.band).toBe('critical');
  });
});

describe('formatting', () => {
  it('formats hours with one decimal at most', () => {
    expect(formatHours(56)).toBe('56 h');
    expect(formatHours(12.55)).toBe('12.6 h');
  });

  it('formats a cost with its currency', () => {
    expect(formatCost(5600, 'USD')).toContain('5,600');
    expect(formatCost(5600, 'USD')).toContain('USD');
  });

  it('survives an unknown currency code', () => {
    expect(formatCost(100, 'not-a-currency')).toContain('not-a-currency');
  });
});
