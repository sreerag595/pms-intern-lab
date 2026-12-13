import { and, eq, sql } from "drizzle-orm"
import { bookings, channels, channelEvents, roomTypes, type Database } from "@pms/db"
import { createBookingInput, type ChannelEvent } from "@pms/contracts"
import { type Property } from "../bookings/inventory"
import { StayWriter } from "../bookings/stay-writer"
import { DomainError } from "../common/domain-error"

// Called inside the same property transaction as front desk writes.
export async function ingest(tx: Database, p: Property, code: string, event: ChannelEvent) {
  const channel = await tx.query.channels.findFirst({ where: eq(channels.code, code) })
  if (!channel) throw new DomainError("not_found", "Unknown channel", 404)
  const channelId = channel.id
  const ref = event.payload.external_ref
  const [receipt] = await tx
    .insert(channelEvents)
    .values({ channelId, eventId: event.event_id, eventType: event.event_type, payload: event })
    .onConflictDoNothing()
    .returning()
  if (!receipt) return "duplicate"
  let booking = await tx.query.bookings.findFirst({
    where: and(
      eq(bookings.propertyId, p.id),
      eq(bookings.channelId, channelId),
      eq(bookings.externalRef, ref),
    ),
  })
  if (!booking && event.event_type !== "reservation.created") return "parked"
  const history = await tx
    .select()
    .from(channelEvents)
    .where(
      and(
        eq(channelEvents.channelId, channelId),
        sql`${channelEvents.payload}->'payload'->>'external_ref' = ${ref}`,
      ),
    )
    .orderBy(channelEvents.id)
  const writer = new StayWriter(tx, p, "channel")
  const time = (item: typeof receipt) => Date.parse((item.payload as ChannelEvent).occurred_at)
  let latest = history.filter((h) => h.status === "processed").reduce((max, h) => Math.max(max, time(h)), 0)

  async function apply(e: ChannelEvent) {
    const data = e.payload
    if (e.event_type === "reservation.cancelled") {
      if (!booking || !["hold", "confirmed"].includes(booking.status)) return "ignored"
      booking = await writer.transition(booking, "cancelled")
      return "applied"
    }
    if (e.event_type === "reservation.created" && booking) return "ignored"
    if (
      e.event_type === "reservation.modified" &&
      (!booking || !["hold", "confirmed"].includes(booking.status) || Date.parse(e.occurred_at) < latest)
    )
      return "ignored"
    const type = await tx.query.roomTypes.findFirst({
      where: and(eq(roomTypes.propertyId, p.id), eq(roomTypes.code, data.room_type_code)),
    })
    if (!type) throw new DomainError("not_found", "Room type not found", 404)
    const input = createBookingInput.parse({
      source: "channel",
      roomTypeId: type.id,
      checkIn: data.check_in,
      checkOut: data.check_out,
      guest: data.guest,
      adults: data.adults ?? booking?.adults,
      children: data.children ?? booking?.children,
      hold: data.hold,
    })
    booking = await writer.save(input, channelId, ref, booking)
    return "applied"
  }
  async function processOne(item: typeof receipt) {
    const outcome = await apply(item.payload as ChannelEvent)
    if (outcome === "applied") latest = Math.max(latest, time(item))
    await tx
      .update(channelEvents)
      .set({ status: outcome === "applied" ? "processed" : "ignored", processedAt: new Date() })
      .where(eq(channelEvents.id, item.id))
    return outcome
  }
  const result = await processOne(receipt)
  if (event.event_type === "reservation.created") {
    const parked = history
      .filter((h) => h.id !== receipt.id && h.status === "pending")
      .sort((a, b) => time(a) - time(b))
    for (const item of parked) await processOne(item)
  }
  return result
}
