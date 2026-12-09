/** Usage: npm run make-admin -- someone@example.com   (grants the ADMIN role to an existing user) */
import { PrismaClient } from '@prisma/client';

const email = process.argv[2]?.toLowerCase();
if (!email) {
  console.error('usage: npm run make-admin -- <email>');
  process.exit(1);
}
const db = new PrismaClient();
const r = await db.user.updateMany({ where: { email }, data: { role: 'ADMIN' } });
await db.auditLog.create({ data: { actorRole: 'SYSTEM', action: 'ADMIN_GRANTED', metadata: { email } } });
console.log(r.count ? `${email} is now an admin` : `no user with email ${email}`);
await db.$disconnect();
