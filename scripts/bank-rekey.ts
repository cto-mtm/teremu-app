/**
 * Recover from a lost or replaced BANK_ACCOUNT_KEY (docs/bank-feeds.md,
 * docs/deploy-runbook.md "Bank account key").
 *
 * Account fingerprints are HMACs under that key. With a new key every
 * stored fingerprint stops matching: the next upload no longer finds its
 * account, and picking the old account is refused as `account_mismatch`.
 * This script forgets the old fingerprints so the accounts relearn them:
 *
 *   - removes `fingerprint` from every restaurants/{rid}/bankAccounts doc;
 *   - deletes every bankAccountClaims/{fingerprint} doc.
 *
 * Nothing else is touched: transactions, statements, matches and invoices
 * stay as they are. Afterwards each account learns its new fingerprint the
 * first time its owner picks it in a statement preview (bank/accounts.ts
 * resolveAccount), so the only cost is one pick per account. Until an
 * account has relearnt it, the one-account-one-location guard cannot see
 * that account.
 *
 * Order: first make sure the NEW key exists (`node scripts/bank-secrets.mjs`)
 * and is deployed, then run this. Running it while the old key is still
 * in use is harmless but pointless: accounts would relearn the same values.
 *
 * Usage (dry run by default: counts only, no writes):
 *   npx tsx scripts/bank-rekey.ts --project <id>
 *   npx tsx scripts/bank-rekey.ts --project <id> --apply
 *
 * Against the emulator: set FIRESTORE_EMULATOR_HOST (e.g. 127.0.0.1:<firestore
 * port from ports.json>) and pass --project demo-app.
 *
 * Requires GOOGLE_APPLICATION_CREDENTIALS (or gcloud application-default
 * credentials) for a real project. Writes directly to Firestore, not
 * through the API.
 */

import { initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    project: { type: 'string' },
    apply: { type: 'boolean', default: false },
  },
  strict: true,
});

const projectId = values.project;
if (!projectId || !/^[a-z0-9-]+$/.test(projectId)) {
  console.error('ERROR: --project <id> is required (no default, so a real project is never hit by accident).');
  process.exit(1);
}
const emulator = process.env.FIRESTORE_EMULATOR_HOST;
if (projectId.startsWith('demo-') && !emulator) {
  console.error('ERROR: a demo- project only exists in the emulator: set FIRESTORE_EMULATOR_HOST.');
  process.exit(1);
}
const apply = values.apply === true;

initializeApp({ projectId });
const db = getFirestore();

/** Commit writes in batches under Firestore's 500-operation limit. */
async function inBatches<T>(items: T[], write: (batch: FirebaseFirestore.WriteBatch, item: T) => void): Promise<void> {
  for (let i = 0; i < items.length; i += 400) {
    const batch = db.batch();
    for (const item of items.slice(i, i + 400)) write(batch, item);
    await batch.commit();
  }
}

async function main() {
  console.log(`Project: ${projectId}${emulator ? ` (emulator ${emulator})` : ''}`);
  console.log(apply ? 'Mode: APPLY (writes)' : 'Mode: dry run (no writes; pass --apply to write)');

  const accounts = (await db.collectionGroup('bankAccounts').get()).docs.filter((d) => d.get('fingerprint'));
  const claims = (await db.collection('bankAccountClaims').get()).docs;
  const restaurants = new Set(accounts.map((d) => d.ref.parent.parent?.id));
  console.log(`Accounts with a fingerprint: ${accounts.length} (in ${restaurants.size} restaurants)`);
  console.log(`Account claims: ${claims.length}`);

  if (!apply) {
    console.log('Dry run: nothing changed.');
    return;
  }
  await inBatches(accounts, (batch, d) => batch.update(d.ref, { fingerprint: FieldValue.delete() }));
  await inBatches(claims, (batch, d) => batch.delete(d.ref));
  console.log(`Done: cleared ${accounts.length} fingerprints, deleted ${claims.length} claims.`);
  console.log('Each account relearns its fingerprint the first time its owner picks it in a statement preview.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
