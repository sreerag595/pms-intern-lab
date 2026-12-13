import { and, eq, inArray, lte, sql } from "drizzle-orm"
import { bookingEvents, bookings, properties, roomBlocks, rooms, roomTypes, type Database } from "@pms/db"
import { occupyingStatuses, overlaps } from "@pms/domain"
import { DomainError } from "../common/domain-error"

export type Property = typeof properties.$inferSelect
export type Booking = typeof bookings.$inferSelect

// One small hotel. Lock a stable row before reading either inventory table.
export async function withInventory<T>(db: Database, work: (tx: Database, property: Property) => Promise<T>) {
  try {
    return await db
      .transaction(async (tx) => {
        const [property] = await tx.select().from(properties).orderBy(properties.id).limit(1).for("update")
        if (!property) throw new DomainError("property_missing", "No property configured", 404)
        const expired = await tx
          .update(bookings)
          .set({
            status: "cancelled",
            updatedAt: new Date(),
            version: sql`${bookings.version}+1`,
          })
          .where(
            and(
              eq(bookings.propertyId, property.id),
              eq(bookings.status, "hold"),
              lte(bookings.holdExpiresAt, new Date()),
            ),
          )
          .returning()
        if (expired.length)
          await tx.insert(bookingEvents).values(
            expired.map((b) => ({
              propertyId: property.id,
              bookingId: b.id,
              type: "cancelled",
              actor: "system",
              payload: { reason: "hold_expired" },
            })),
          )
        // Roll back rejected work independently so expiry survives a conflict.
        try {
          return await tx.transaction((inner) => work(inner, property))
        } catch (error) {
          if (error instanceof DomainError) return error
          throw error
        }
      })
      .then((result) => {
        if (result instanceof DomainError) throw result
        return result as T
      })
  } catch (error) {
    const pg = (error as { cause?: unknown }).cause ?? error
    if ((pg as { code?: string }).code === "23P01") throw unavailable()
    throw error
  }
}

export function unavailable() {
  return new DomainError("room_unavailable", "Room unavailable", 409)
}

export async function inventory(db: Database, propertyId: number, type: number | string) {
  const category = await db.query.roomTypes.findFirst({
    where: and(
      eq(roomTypes.propertyId, propertyId),
      typeof type === "string" ? eq(roomTypes.code, type) : eq(roomTypes.id, type),
    ),
  })
  if (!category) throw new DomainError("not_found", "Room type not found", 404)
  const candidates = await db
    .select()
    .from(rooms)
    .where(
      and(
        eq(rooms.propertyId, propertyId),
        eq(rooms.roomTypeId, category.id),
        eq(rooms.status, "in_service"),
      ),
    )
    .orderBy(rooms.id)
  const ids = candidates.map((r) => r.id)
  const stays = await db
    .select()
    .from(bookings)
    .where(and(inArray(bookings.roomId, ids), inArray(bookings.status, occupyingStatuses)))
  const blocks = await db.select().from(roomBlocks).where(inArray(roomBlocks.roomId, ids))
  function free(from: string, to: string, except?: string) {
    return candidates.filter(
      (room) =>
        !stays.some(
          (s) =>
            s.id !== except &&
            s.roomId === room.id &&
            overlaps({ from, to }, { from: s.checkIn, to: s.checkOut }),
        ) &&
        !blocks.some(
          (b) => b.roomId === room.id && overlaps({ from, to }, { from: b.startsOn, to: b.endsOn }),
        ),
    )
  }
  return { category, free, total: ids.length }
}
