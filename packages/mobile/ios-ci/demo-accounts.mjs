// Screenshot suite: gives the demo seed's project manager and site
// supervisor (packages/api/prisma/seed.ts) this run's generated password, so
// the flows type a value that is masked in the log and removed from the
// artifact (collect.sh), not the seed's own password. Prints only a count.
// Usage (DATABASE_URL and SMOKE_PASSWORD in the environment):
//   node demo-accounts.mjs <packages/api directory>
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(path.join(process.argv[2], 'package.json'));
const { PrismaClient } = require('@prisma/client');
const bcrypt = require('bcryptjs');

const password = process.env.SMOKE_PASSWORD;
if (!password) {
  console.error('SMOKE_PASSWORD is not set');
  process.exit(1);
}
const prisma = new PrismaClient();
// Invented first and last names for the greeting on the screenshots (the
// seed's names are role words).
const names = { 'pm@demo.com': ['Amina', 'Wekesa'], 'supervisor@demo.com': ['Joseph', 'Mutua'] };
const passwordHash = await bcrypt.hash(password, 10);
const result = { count: 0 };
for (const [email, [firstName, lastName]] of Object.entries(names)) {
  const r = await prisma.user.updateMany({ where: { email }, data: { passwordHash, firstName, lastName } });
  result.count += r.count;
}
await prisma.$disconnect();
console.log(`Demo accounts given this run's password: ${result.count} of 2`);
process.exit(result.count === 2 ? 0 : 1);
