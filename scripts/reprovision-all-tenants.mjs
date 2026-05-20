// One-shot re-provision — pushes the current provisioner template to all
// existing tenants. Used after retiring/adding agents in provisioner.ts
// without forcing every user to re-onboard.

import { MongoClient } from 'mongodb';

const url = process.env.MONGO_URL || 'mongodb://mongo:27017';
const client = new MongoClient(url);
await client.connect();

try {
  const sysDb = client.db('contra_system');
  const personsCol = sysDb.collection('persons');
  const persons = await personsCol.find({}, { projection: { _id: 0 } }).toArray();
  console.log(`[reprovision] found ${persons.length} tenant(s)`);

  // Lazy-load the provisioner from the running container's dist build.
  const { provisionAgents } = await import('/app/dist/agents/provisioner.js');

  for (const p of persons) {
    try {
      await provisionAgents(p);
      console.log(`[reprovision] OK tenant=${p.tenantId}`);
    } catch (err) {
      console.error(`[reprovision] FAIL tenant=${p.tenantId}:`, err?.message ?? err);
    }
  }
} finally {
  await client.close();
}
