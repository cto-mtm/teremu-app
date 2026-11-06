import { randomBytes } from 'node:crypto';
import { secretsRun } from './lib/secrets.mjs';

// ─── Bank secrets → Secret Manager (docs/bank-feeds.md, docs/security.md) ─
//
//   node scripts/bank-secrets.mjs              create BANK_ACCOUNT_KEY if missing
//   node scripts/bank-secrets.mjs --dry-run    check what exists, write nothing
//   --project <id>                             default: firebase/.firebaserc
//
// BANK_ACCOUNT_KEY is the HMAC key of bank account fingerprints
// (firebase/functions/src/bank/accounts.ts): an account number is never
// stored, only HMAC-SHA256(key, number). It is generated here (never
// typed) and NEVER regenerated once it exists: a new key would stop every
// stored fingerprint from recognising its account, and the
// one-account-one-location claims would no longer match. There is no
// --rotate for that reason. The `api` function binds the secret, so a
// deploy fails without it (scripts/deploy.mjs checks first). Values are
// never printed.

const { project, dryRun, secretState, setSecret, restore, finish } = secretsRun();

console.log(`\n🔐 Bank secrets for project ${project}${dryRun ? ' (dry run — nothing is written)' : ''}\n`);

const state = secretState('BANK_ACCOUNT_KEY');
console.log(`  BANK_ACCOUNT_KEY:  ${state}\n`);

if (state === 'present') {
  console.log('✓ BANK_ACCOUNT_KEY already exists — left untouched (it is never regenerated).');
} else if (state === 'stale') {
  // The enabled version is the one the stored fingerprints were made with.
  restore('BANK_ACCOUNT_KEY');
} else {
  setSecret('BANK_ACCOUNT_KEY', randomBytes(32).toString('base64'));
}

finish();
