import postgres from 'postgres';
export const sql = postgres(process.env.DATABASE_URL);
export async function visitFor(id, ownerId) {
  const rows = await sql`SELECT id, summary FROM visits WHERE id = ${id} AND owner_id = ${ownerId}`;
  return rows[0] || null;
}
export async function updateVisit(id, ownerId, fields) {
  return sql`UPDATE visits SET ${sql(fields, 'summary', 'mood')} WHERE id = ${id} AND owner_id = ${ownerId}`;
}
