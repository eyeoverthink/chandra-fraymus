/**
 * Fleet tools for the clinic scheduler (appointments.js): `clinic.appointment.*`.
 *   find_slots  safe: free times, provider-local and UTC
 *   list        safe: the run's own patient's upcoming visits (needs a verified patient on the run)
 *   book / cancel / reschedule  risk 'approval': each waits for a staff member's yes (the fleet's approval flow), and
 *               refuses to act when called without one (defence in depth: a direct call is not a person's yes).
 * The patient is the run's verified subject (ctx.customerId), never a value the model wrote; with none, `patientRef`
 * from the call is used (usually a sealed placeholder the staff member sees unsealed on the approval card).
 */
import { defaultAppointments } from './appointments.js';

const str = (max, description) => ({ type: 'string', maxLength: max, description });
const human = ctx => ctx?.approvedBy === 'human';

export function createClinicTools({ appointments = null } = {}) {
  const store = async () => appointments || defaultAppointments();
  // the run's verified patient; else the patientRef the call names (a staff run). A sealed placeholder is never a patient
  // reference (review I2: it would book under, or match, "⟦NAME_1⟧"), and cancel / reschedule always match a patient.
  const patientOf = (ctx, args) => {
    if (ctx?.customerId) return { ref: String(ctx.customerId) };
    const ref = String(args?.patientRef || '').trim();
    if (!ref) return { error: 'no verified patient on this conversation and no patientRef given; nothing was changed' };
    if (/⟦[^⟧]*⟧/.test(ref)) return { error: 'patientRef is a sealed placeholder, not a patient reference; nothing was changed' };
    return { ref };
  };
  const unapproved = { error: 'this change waits for a staff member to approve it; nothing was changed', needsApproval: true };
  return [
    { name: 'clinic.appointment.find_slots', group: 'clinic', risk: 'safe', readOnly: true, network: 'local',
      description: 'Find free appointment times at the clinic, optionally on one date (YYYY-MM-DD, the provider\'s local date) and for one provider. Times are shown in the provider\'s time zone.',
      parameters: { type: 'object', properties: { date: str(10, 'YYYY-MM-DD'), providerId: str(60, 'Provider id, if the patient asked for one'), limit: { type: 'integer', minimum: 1, maximum: 50 } }, additionalProperties: false },
      execute: async ({ args }) => { const a = await store(); return { slots: a.findSlots({ date: args.date || null, providerId: args.providerId || null, limit: args.limit || 10 }), providers: a.providers() }; } },
    { name: 'clinic.appointment.list', group: 'clinic', risk: 'safe', readOnly: true, network: 'local',
      description: "List the upcoming appointments of the patient this conversation is about (the verified patient only).",
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async (_call, ctx) => (ctx?.customerId ? { appointments: (await store()).list({ patientRef: String(ctx.customerId) }) } : { needsVerification: true, error: 'no verified patient on this conversation' }) },
    { name: 'clinic.appointment.book', group: 'clinic', risk: 'approval', network: 'local',
      description: 'Book a free appointment slot for the patient. A staff member approves every booking before it is made. Two bookings can never take the same slot.',
      parameters: { type: 'object', properties: { slotId: str(60, 'The slotId from find_slots'), reason: str(500, "The reason for the visit, in the patient's words"), patientRef: str(200, 'The patient, as written in the conversation (placeholders kept)') }, required: ['slotId'], additionalProperties: false },
      execute: async ({ args }, ctx) => {
        if (!human(ctx)) return unapproved;
        const p = patientOf(ctx, args);
        if (p.error) return { booked: false, error: p.error };
        return (await store()).book({ slotId: args.slotId, patientRef: p.ref, reason: args.reason || null, approvedBy: 'human', runId: ctx?.runId || null });
      } },
    { name: 'clinic.appointment.cancel', group: 'clinic', risk: 'approval', network: 'local',
      description: "Cancel one of the patient's appointments. A staff member approves it first.",
      parameters: { type: 'object', properties: { appointmentId: str(60, 'The appointment id'), reason: str(300, 'Why'), patientRef: str(200, 'The patient the appointment belongs to (staff runs with no verified patient)') }, required: ['appointmentId'], additionalProperties: false },
      execute: async ({ args }, ctx) => {
        if (!human(ctx)) return unapproved;
        const p = patientOf(ctx, args);
        if (p.error) return { cancelled: false, error: p.error };
        return (await store()).cancel({ appointmentId: args.appointmentId, patientRef: p.ref, approvedBy: 'human', reason: args.reason || null });
      } },
    { name: 'clinic.appointment.reschedule', group: 'clinic', risk: 'approval', network: 'local',
      description: "Move one of the patient's appointments to another free slot. A staff member approves it first; the old time is released only if the new one is booked.",
      parameters: { type: 'object', properties: { appointmentId: str(60, 'The appointment id'), slotId: str(60, 'The new slotId from find_slots'), patientRef: str(200, 'The patient the appointment belongs to (staff runs with no verified patient)') }, required: ['appointmentId', 'slotId'], additionalProperties: false },
      execute: async ({ args }, ctx) => {
        if (!human(ctx)) return unapproved;
        const p = patientOf(ctx, args);
        if (p.error) return { rescheduled: false, error: p.error };
        return (await store()).reschedule({ appointmentId: args.appointmentId, slotId: args.slotId, patientRef: p.ref, approvedBy: 'human', runId: ctx?.runId || null });
      } },
  ];
}
