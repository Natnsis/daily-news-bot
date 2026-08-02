import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import dotenv from 'dotenv';
import dns from 'node:dns';

dotenv.config();

// Prefer IPv4 for DNS lookups: on networks where the IPv6 route to Neon's
// pooler is dropped/blackholed rather than actively refused, connections
// hang until the OS gives up, surfacing as an ETIMEDOUT on the first query.
dns.setDefaultResultOrder('ipv4first');

const connectionString = process.env.DATABASE_URL;

const pool = new pg.Pool({ connectionString, connectionTimeoutMillis: 10_000 });
pool.on("error", (err) => {
  console.error("Unexpected idle Postgres client error:", err.message);
});
const adapter = new PrismaPg(pool);

export const prisma = new PrismaClient({ adapter });
