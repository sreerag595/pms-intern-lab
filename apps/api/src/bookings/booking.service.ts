import { Inject, Injectable } from "@nestjs/common"
import { createHash } from "node:crypto"
import { and, desc, eq, sql } from "drizzle-orm"
import type { BookingAction, BookingStatus, CreateBookingInput, CreateBlockInput } from "@pms/contracts"
import {
  bookingEvents,
  bookings,
  channels,
  guests,
  rooms,
  roomTypes,
  roomBlocks,
  idempotencyKeys,
  type Database,
} from "@pms/db"
import { DomainError } from "../common/domain-error"
import { DRIZZLE } from "../db.module"
import { inventory, unavailable, withInventory } from "./inventory"
import { StayWriter } from "./stay-writer"
import { invalid } from "./validation"

const targets: Record<BookingAction, BookingStatus> = {
  confirm: "confirmed",
  cancel: "cancelled",
  "check-in": "checked_in",
  "check-out": "checked_out",
  "no-show": "no_show",
}

@Injectable()
export class BookingService {
  constructor(@Inject(DRIZZLE) private readonly db: Database) {}

  async createBooking(input: CreateBookingInput, key?: string) {
    if (key !== undefined && (!key.trim() || key.length > 200)) invalid("Idempotency-Key", "Invalid key")
    return withInventory(this.db, async (tx, p) => {
      const requestHash = createHash("sha256").update(JSON.stringify(input)).digest("hex")
      if (key) {
        const prior = await tx.query.idempotencyKeys.findFirst({ where: eq(idempotencyKeys.key, key) })
        if (prior) {
          if (prior.requestHash !== requestHash)
            throw new DomainError("key_conflict", "Key already used for another request")
          return prior.responseBody
        }
      }
      const channel = await tx.query.channels.findFirst({
        where: eq(channels.code, input.source === "walkin" ? "walkin" : "direct"),
      })
      if (!channel) throw new DomainError("channel_unknown", "Missing channel", 404)
      const booking = await new StayWriter(tx, p, "front-desk").save(input, channel.id)
      const responseBody = await this.getById(booking.id, tx)
      if (key)
        await tx
          .insert(idempotencyKeys)
          .values({ key, scope: "bookings", requestHash, responseBody, responseStatus: 201 })
      return responseBody
    })
  }

  action(id: string, action: BookingAction, reason?: string) {
    return withInventory(this.db, async (tx, p) => {
      const booking = await tx.query.bookings.findFirst({
        where: and(eq(bookings.id, id), eq(bookings.propertyId, p.id)),
      })
      if (!booking) throw new DomainError("not_found", "Booking not found", 404)
      return new StayWriter(tx, p, "front-desk").transition(booking, targets[action], reason)
    })
  }

  block(input: CreateBlockInput) {
    if (input.startsOn >= input.endsOn) invalid("endsOn", "End must follow start")
    return withInventory(this.db, async (tx, p) => {
      const room = await tx.query.rooms.findFirst({
        where: and(eq(rooms.id, input.roomId), eq(rooms.propertyId, p.id)),
      })
      if (!room) throw new DomainError("not_found", "Room not found", 404)
      const { free } = await inventory(tx, p.id, room.roomTypeId)
      if (!free(input.startsOn, input.endsOn).some((r) => r.id === room.id)) throw unavailable()
      const [block] = await tx.insert(roomBlocks).values(input).returning()
      return block
    })
  }
  async list(filters: { from?: string; to?: string; status?: string }) {
    if (filters.from && filters.to && filters.from >= filters.to) invalid("to", "End must follow start")
    return withInventory(this.db, async (tx, p) => {
      const where = [eq(bookings.propertyId, p.id)]
      if (filters.status) where.push(eq(bookings.status, filters.status))
      if (filters.from && filters.to) {
        where.push(
          sql`daterange(${bookings.checkIn}, ${bookings.checkOut}, '[)')
            && daterange(${filters.from}, ${filters.to}, '[)')`,
        )
      }

      const rows = await tx
        .select({
          booking: bookings,
          guestName: guests.name,
          roomNumber: rooms.number,
          roomTypeCode: roomTypes.code,
          channelCode: channels.code,
        })
        .from(bookings)
        .innerJoin(guests, eq(guests.id, bookings.guestId))
        .leftJoin(rooms, eq(rooms.id, bookings.roomId))
        .innerJoin(roomTypes, eq(roomTypes.id, bookings.roomTypeId))
        .innerJoin(channels, eq(channels.id, bookings.channelId))
        .where(and(...where))
        .orderBy(desc(bookings.checkIn))
        .limit(500)

      return rows.map((r) => ({
        ...r.booking,
        guestName: r.guestName,
        roomNumber: r.roomNumber,
        roomTypeCode: r.roomTypeCode,
        channelCode: r.channelCode,
      }))
    })
  }

  async getById(id: string, db: Database = this.db) {
    const [row] = await db
      .select({
        booking: bookings,
        guestName: guests.name,
        roomNumber: rooms.number,
        roomTypeCode: roomTypes.code,
        channelCode: channels.code,
      })
      .from(bookings)
      .innerJoin(guests, eq(guests.id, bookings.guestId))
      .leftJoin(rooms, eq(rooms.id, bookings.roomId))
      .innerJoin(roomTypes, eq(roomTypes.id, bookings.roomTypeId))
      .innerJoin(channels, eq(channels.id, bookings.channelId))
      .where(eq(bookings.id, id))

    if (!row) throw new DomainError("not_found", "Booking not found", 404)
    return {
      ...row.booking,
      guestName: row.guestName,
      roomNumber: row.roomNumber,
      roomTypeCode: row.roomTypeCode,
      channelCode: row.channelCode,
    }
  }

  async eventsFor(bookingId: string) {
    return this.db
      .select()
      .from(bookingEvents)
      .where(eq(bookingEvents.bookingId, bookingId))
      .orderBy(bookingEvents.createdAt)
  }
}
