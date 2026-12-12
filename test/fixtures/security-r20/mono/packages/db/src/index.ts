import { Pool } from 'pg';
const pool = new Pool();
export async function runQuery(sql: string) {
  return pool.query(sql);
}
export async function runSafe(sql: string, args: unknown[]) {
  return pool.query(sql, args);
}
