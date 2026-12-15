import { initTRPC } from '@trpc/server';
const t = initTRPC.create();
export const appRouter = t.router({
  patient: t.procedure.input((v: unknown) => v).query(({ input }) => ({ input })),
});
