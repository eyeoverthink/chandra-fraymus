// Round-6 audit (2026-12-08): Solace's calendar.schedule was the social-media content calendar. The clinic scheduler:
// providers, slots, book / cancel / reschedule, no double booking, time-zone-correct slots, signed receipts, and the
// fleet tools clinic.appointment.* behind the approval flow.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createAppointments, zonedToUtc, localOf, tzOffsetMs } from '../server/clinic/appointments.js';
import { createClinicTools } from '../server/clinic/tools.js';
import { needsApproval } from '../server/fleet/tool-select.js';

const NOW = Date.UTC(2026, 11, 8, 12);   // Tue 8 Dec 2026, 04:00 in Los Angeles
const mk = () => {
  const a = createAppointments({ db: new Database(':memory:'), clock: () => NOW });
  a.addProvider({ id: 'lee', name: 'Dr. Lee', timezone: 'America/Los_Angeles' });
  a.addProvider({ id: 'roy', name: 'Dr. Roy', timezone: 'Europe/Paris' });
  return a;
};

test('time zones: provider-local hours are stored in UTC, DST-correct', () => {
  // 09:00 in Los Angeles in December (PST, UTC-8) is 17:00 UTC; in July (PDT, UTC-7) 16:00 UTC
  assert.equal(new Date(zonedToUtc(2026, 12, 15, 9, 0, 'America/Los_Angeles')).toISOString(), '2026-12-15T17:00:00.000Z');
  assert.equal(new Date(zonedToUtc(2026, 7, 14, 9, 0, 'America/Los_Angeles')).toISOString(), '2026-07-14T16:00:00.000Z');
  assert.equal(new Date(zonedToUtc(2026, 12, 15, 9, 0, 'Europe/Paris')).toISOString(), '2026-12-15T08:00:00.000Z');
  // the day the clocks change (8 March 2026 in the US): 09:00 is already PDT
  assert.equal(new Date(zonedToUtc(2026, 3, 8, 9, 0, 'America/New_York')).toISOString(), '2026-03-08T13:00:00.000Z');
  assert.equal(tzOffsetMs(Date.UTC(2026, 11, 15), 'Asia/Kolkata'), 5.5 * 3600_000);
  assert.deepEqual(localOf(Date.UTC(2026, 11, 15, 17), 'America/Los_Angeles'), { date: '2026-12-15', time: '09:00', weekday: 'Tue' });
});

test('slots: made in the provider\'s zone, listed by provider-local date; unknown zone refused', () => {
  const a = mk();
  const made = a.addSlots('lee', { date: '2026-12-15', from: '09:00', to: '11:00', minutes: 30 });
  assert.equal(made.length, 4);
  assert.equal(made[0].start, '2026-12-15T17:00:00.000Z');
  assert.deepEqual([made[0].local.date, made[0].local.time, made[0].local.weekday], ['2026-12-15', '09:00', 'Tue']);
  assert.equal(a.addSlots('lee', { date: '2026-12-15', from: '09:00', to: '11:00', minutes: 30 }).length, 0, 'no duplicate slots');
  a.addSlots('roy', { date: '2026-12-15', from: '09:00', to: '10:00', minutes: 60 });
  // 23:30 in Los Angeles on the 15th is the 16th in UTC: it still lists under the 15th
  a.addSlots('lee', { date: '2026-12-15', from: '23:00', to: '23:59', minutes: 30 });
  const day = a.findSlots({ date: '2026-12-15', providerId: 'lee' });
  assert.equal(day.length, 5);
  assert.ok(day.at(-1).start.startsWith('2026-12-16T07:00'));
  assert.equal(a.findSlots({ date: '2026-12-15' }).length, 6);
  assert.throws(() => a.addProvider({ name: 'X', timezone: 'Mars/Olympus' }), /time zone/);
  // past slots are never offered or bookable
  a.addSlots('lee', { date: '2026-12-07', from: '09:00', to: '10:00', minutes: 60 });
  assert.equal(a.findSlots({ date: '2026-12-07' }).length, 0);
});

test('book / cancel / reschedule with receipts; no double booking, also when two calls race', () => {
  const a = mk();
  const [s1, s2, s3] = a.addSlots('lee', { date: '2026-12-15', from: '09:00', to: '10:30', minutes: 30 });
  const b = a.book({ slotId: s1.slotId, patientRef: 'pt-1', reason: 'follow-up', approvedBy: 'human' });
  assert.equal(b.booked, true);
  assert.equal(a.verify(b.appointment.appointmentId).outcome, 'verified');
  const again = a.book({ slotId: s1.slotId, patientRef: 'pt-2', approvedBy: 'human' });
  assert.equal(again.booked, false); assert.equal(again.taken, true);
  assert.equal(a.findSlots({ date: '2026-12-15' }).some(s => s.slotId === s1.slotId), false);
  // racing: many bookings of one slot, exactly one wins
  const race = Array.from({ length: 10 }, (_, i) => a.book({ slotId: s2.slotId, patientRef: `pt-r${i}` }));
  assert.equal(race.filter(r => r.booked).length, 1);
  // reschedule moves pt-1 to s3 and frees s1; rescheduling onto a taken slot changes nothing
  const bad = a.reschedule({ appointmentId: b.appointment.appointmentId, slotId: s2.slotId, patientRef: 'pt-1' });
  assert.equal(bad.rescheduled, false);
  assert.equal(a.get(b.appointment.appointmentId).status, 'booked');
  const mv = a.reschedule({ appointmentId: b.appointment.appointmentId, slotId: s3.slotId, patientRef: 'pt-1', approvedBy: 'human' });
  assert.equal(mv.rescheduled, true);
  assert.equal(a.get(b.appointment.appointmentId).status, 'rescheduled');
  assert.ok(a.findSlots({ date: '2026-12-15' }).some(s => s.slotId === s1.slotId));
  // another patient cannot cancel pt-1's visit; pt-1 can
  assert.equal(a.cancel({ appointmentId: mv.appointment.appointmentId, patientRef: 'pt-2' }).cancelled, false);
  const c = a.cancel({ appointmentId: mv.appointment.appointmentId, patientRef: 'pt-1', approvedBy: 'human' });
  assert.equal(c.cancelled, true);
  assert.equal(a.verify(mv.appointment.appointmentId).outcome, 'verified');
  assert.equal(a.list({ patientRef: 'pt-1' }).length, 0);
});

test('fleet tools: find_slots is safe; book / cancel / reschedule wait for a person and bind to the run\'s patient', async () => {
  const a = mk();
  const [s1] = a.addSlots('lee', { date: '2026-12-15', from: '09:00', to: '10:00', minutes: 30 });
  const tools = Object.fromEntries(createClinicTools({ appointments: a }).map(t => [t.name, t]));
  assert.deepEqual(Object.keys(tools).sort(), ['clinic.appointment.book', 'clinic.appointment.cancel', 'clinic.appointment.find_slots', 'clinic.appointment.list', 'clinic.appointment.reschedule']);
  assert.equal(needsApproval(tools['clinic.appointment.find_slots'], { date: '2026-12-15' }), false);
  for (const n of ['book', 'cancel', 'reschedule']) assert.equal(needsApproval(tools[`clinic.appointment.${n}`], {}), true, n);
  const found = await tools['clinic.appointment.find_slots'].execute({ args: { date: '2026-12-15' } }, {});
  assert.equal(found.slots.length, 2);
  // a direct call with no person's yes changes nothing
  const noYes = await tools['clinic.appointment.book'].execute({ args: { slotId: s1.slotId } }, { customerId: 'pt-1' });
  assert.equal(noYes.needsApproval, true);
  assert.equal(a.findSlots({ date: '2026-12-15' }).length, 2);
  // approved: the patient is the run's subject, not the model's patientRef
  const ok = await tools['clinic.appointment.book'].execute({ args: { slotId: s1.slotId, patientRef: 'someone-else' } }, { customerId: 'pt-1', approvedBy: 'human', runId: 'r1' });
  assert.equal(ok.booked, true);
  assert.equal((await tools['clinic.appointment.list'].execute({ args: {} }, { customerId: 'pt-1' })).appointments.length, 1);
  assert.equal((await tools['clinic.appointment.list'].execute({ args: {} }, { customerId: 'someone-else' })).appointments.length, 0);
  assert.equal((await tools['clinic.appointment.list'].execute({ args: {} }, {})).needsVerification, true);
  const { checkSchema } = await import('../server/agent/schema.js');
  for (const t of Object.values(tools)) assert.doesNotThrow(() => checkSchema(t.parameters), t.name);
});

test('review I2: with no verified patient, cancel / reschedule must name the owner; placeholders are never a patient', async () => {
  const a = mk();
  const [s1, s2] = a.addSlots('lee', { date: '2026-12-15', from: '09:00', to: '10:00', minutes: 30 });
  const tools = Object.fromEntries(createClinicTools({ appointments: a }).map(t => [t.name, t]));
  const appt = a.book({ slotId: s1.slotId, patientRef: 'pt-1', approvedBy: 'human' }).appointment.appointmentId;
  const staff = { approvedBy: 'human', runId: 'staff-run' };   // an approved call on a run with no verified patient
  assert.equal((await tools['clinic.appointment.cancel'].execute({ args: { appointmentId: appt } }, staff)).cancelled, false);
  assert.equal((await tools['clinic.appointment.cancel'].execute({ args: { appointmentId: appt, patientRef: 'pt-2' } }, staff)).cancelled, false);
  assert.equal((await tools['clinic.appointment.reschedule'].execute({ args: { appointmentId: appt, slotId: s2.slotId } }, staff)).rescheduled, false);
  assert.equal((await tools['clinic.appointment.cancel'].execute({ args: { appointmentId: appt, patientRef: '⟦NAME_1⟧' } }, staff)).cancelled, false);
  assert.equal(a.get(appt).status, 'booked');
  // the store itself refuses an unnamed owner too
  assert.equal(a.cancel({ appointmentId: appt }).cancelled, false);
  assert.equal(a.reschedule({ appointmentId: appt, slotId: s2.slotId }).rescheduled, false);
  // the right owner named by staff works
  assert.equal((await tools['clinic.appointment.cancel'].execute({ args: { appointmentId: appt, patientRef: 'pt-1' } }, staff)).cancelled, true);
  // booking under a sealed placeholder is refused, by the tool and by the store
  const ph = await tools['clinic.appointment.book'].execute({ args: { slotId: s2.slotId, patientRef: '⟦NAME_1⟧' } }, staff);
  assert.equal(ph.booked, false); assert.match(ph.error, /placeholder/);
  assert.equal(a.book({ slotId: s2.slotId, patientRef: 'Hi ⟦NAME_2⟧' }).booked, false);
});

test('review M3: a spring-forward gap time moves forward; a fall-back time is its first occurrence', () => {
  // 02:30 does not exist in New York on 8 March 2026: it becomes 03:30 EDT (07:30 UTC), not 01:30 EST
  assert.equal(new Date(zonedToUtc(2026, 3, 8, 2, 30, 'America/New_York')).toISOString(), '2026-03-08T07:30:00.000Z');
  // 01:30 happens twice on 1 November 2026: the first (EDT, 05:30 UTC)
  assert.equal(new Date(zonedToUtc(2026, 11, 1, 1, 30, 'America/New_York')).toISOString(), '2026-11-01T05:30:00.000Z');
  assert.equal(new Date(zonedToUtc(2026, 3, 29, 2, 30, 'Europe/Paris')).toISOString(), '2026-03-29T01:30:00.000Z');
});
