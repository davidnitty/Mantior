#!/usr/bin/env node

import { Command } from 'commander';
import * as dotenv from 'dotenv';

import {
  setupAutonomyCommand,
  setupDiscoverCommand,
  setupFixCommand,
  setupGlobalCommands,
  setupInitCommand,
  setupLogsCommand,
  setupRollbackCommand,
  setupScanCommand,
  setupServerCommand,
  setupStatusCommand,
  setupValidateCommand,
  setupVerifyCommand,
} from './cli/commands';
import { initTracing } from './tracing';

// Load environment variables first so config interpolation and logging see them.
dotenv.config();
initTracing();

const program = new Command();

setupGlobalCommands(program);
setupInitCommand(program);
setupValidateCommand(program);
setupAutonomyCommand(program);
setupScanCommand(program);
setupDiscoverCommand(program);
setupFixCommand(program);
setupVerifyCommand(program);
setupStatusCommand(program);
setupLogsCommand(program);
setupRollbackCommand(program);
setupServerCommand(program);

// Show help when run with no arguments.
if (process.argv.length === 2) {
  program.outputHelp();
} else {
  program.parse(process.argv);
}
