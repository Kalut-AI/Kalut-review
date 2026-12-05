#!/usr/bin/env node
import { main } from '../src/review.mjs';

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error('Kalut review:', error.publicMessage || 'Review could not complete. Check the CI inputs, credentials and job status.');
  process.exitCode = 1;
}
