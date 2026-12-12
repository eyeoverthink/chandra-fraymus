import { prisma } from './db';
export async function GET(req: any, res: any) { const q = req.query.q; res.json(await prisma.$queryRawUnsafe(`SELECT * FROM rx WHERE drug LIKE '%${q}%'`)); }
