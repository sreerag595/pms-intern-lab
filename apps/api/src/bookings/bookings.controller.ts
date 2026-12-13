import { Body, Headers, HttpCode, Controller, Get, Inject, Param, Post, Query } from "@nestjs/common"
import {
  bookingAction,
  transitionInput,
  createBlockInput,
  availabilityQuery,
  createBookingInput,
  listBookingsQuery,
} from "@pms/contracts"
import { z } from "zod"
import { AvailabilityService } from "./availability.service"
import { BookingService } from "./booking.service"

@Controller("api")
export class BookingsController {
  constructor(
    @Inject(BookingService) private readonly bookings: BookingService,
    @Inject(AvailabilityService) private readonly availability: AvailabilityService,
  ) {}

  @Post("bookings")
  create(@Body() body: unknown, @Headers("idempotency-key") key?: string) {
    return this.bookings.createBooking(createBookingInput.parse(body), key)
  }

  @Post("bookings/:id/:action")
  @HttpCode(200)
  action(@Param("id") id: string, @Param("action") action: string, @Body() body: unknown) {
    return this.bookings.action(
      z.string().uuid().parse(id),
      bookingAction.parse(action),
      transitionInput.parse(body ?? {}).reason,
    )
  }

  @Post("room-blocks")
  createBlock(@Body() body: unknown) {
    return this.bookings.block(createBlockInput.parse(body))
  }

  @Get("bookings")
  async list(@Query() query: unknown) {
    return this.bookings.list(listBookingsQuery.parse(query))
  }

  @Get("availability")
  async availabilityFor(@Query() query: unknown) {
    const q = availabilityQuery.parse(query)
    return this.availability.forRange(q.roomTypeId, q.from, q.to)
  }
}
