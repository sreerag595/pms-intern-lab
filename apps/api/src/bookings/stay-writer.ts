import { eq, or, sql } from "drizzle-orm"
import { bookingEvents, bookings, guests, type Database } from "@pms/db"
import { HOLD_TTL_MINUTES, type BookingStatus, type CreateBookingInput } from "@pms/contracts"
import { allowedTransitions, canTransition } from "@pms/domain"
import { DomainError } from "../common/domain-error"
import { inventory, unavailable, type Booking, type Property } from "./inventory"
import { validateStay } from "./validation"

export class StayWriter {
  constructor(
    readonly db: Database,
    readonly property: Property,
    readonly actor: string,
  ) {}

  async audit(b: Booking, type: string, payload: unknown) {
    await this.db
      .insert(bookingEvents)
      .values({ propertyId: b.propertyId, bookingId: b.id, type, actor: this.actor, payload })
  }

  async transition(b: Booking, status: BookingStatus, reason?: string) {
    const from = b.status as BookingStatus
    if (!canTransition(from, status))
      throw new DomainError("invalid_transition", "Transition unavailable", 409, {
        allowed: allowedTransitions[from],
      })
    const [updated] = await this.db
      .update(bookings)
      .set({ status, holdExpiresAt: null, updatedAt: new Date(), version: b.version + 1 })
      .where(eq(bookings.id, b.id))
      .returning()
    await this.audit(b, status, { from, status, reason })
    return updated!
  }

  private async guestId(guest: CreateBookingInput["guest"]) {
    const email = guest.email?.toLowerCase()
    const phone = guest.phone
    if (this.actor === "channel" && (email || phone)) {
      const existing = await this.db.query.guests.findFirst({
        where: or(
          email ? sql`lower(${guests.email}) = ${email}` : undefined,
          phone ? eq(guests.phone, phone) : undefined,
        ),
        orderBy: guests.id,
      })
      if (existing) return existing.id
    }
    const [created] = await this.db
      .insert(guests)
      .values({ ...guest, email })
      .returning()
    return created!.id
  }

  async save(input: CreateBookingInput, channelId: number, externalRef?: string, previous?: Booking) {
    const { checkIn, checkOut, roomTypeId, adults, children } = input
    const nights = validateStay(checkIn, checkOut, this.property.timezone)
    const { category, free } = await inventory(this.db, this.property.id, roomTypeId)
    const open = free(checkIn, checkOut, previous?.id)
    const room = open.find((r) => r.id === previous?.roomId) ?? open[0]
    if (!room) throw unavailable()
    const values = {
      roomId: room.id,
      roomTypeId,
      checkIn,
      checkOut,
      adults,
      children,
      rateCents: category.baseRateCents * nights,
    }
    if (previous) {
      const [updated] = await this.db
        .update(bookings)
        .set({ ...values, version: previous.version + 1, updatedAt: new Date() })
        .where(eq(bookings.id, previous.id))
        .returning()
      await this.audit(previous, "modified", values)
      return updated!
    }
    const [created] = await this.db
      .insert(bookings)
      .values({
        ...values,
        propertyId: this.property.id,
        currency: this.property.currency,
        guestId: await this.guestId(input.guest),
        channelId,
        externalRef,
        status: input.hold ? "hold" : "confirmed",
        notes: input.notes,
        holdExpiresAt: input.hold ? new Date(Date.now() + HOLD_TTL_MINUTES * 60000) : null,
      })
      .returning()
    await this.audit(created!, "created", { status: created!.status, roomId: room.id })
    return created!
  }
}
