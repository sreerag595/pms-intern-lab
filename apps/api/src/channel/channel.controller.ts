import { Controller, Inject, Param, Post, Req, Res, type RawBodyRequest } from "@nestjs/common"
import type { FastifyRequest, FastifyReply } from "fastify"
import { channelEvent } from "@pms/contracts"
import type { Database } from "@pms/db"
import { DRIZZLE } from "../db.module"
import { verifySignature } from "../common/signature"
import { DomainError } from "../common/domain-error"
import { withInventory } from "../bookings/inventory"
import { ingest } from "./ingest"

@Controller("webhooks")
export class ChannelController {
  constructor(@Inject(DRIZZLE) private readonly db: Database) {}
  @Post("channel/:code")
  async inbound(
    @Param("code") code: string,
    @Req() request: RawBodyRequest<FastifyRequest>,
    @Res() reply: FastifyReply,
  ) {
    const timestamp = request.headers["x-channel-timestamp"]
    const signature = request.headers["x-channel-signature"]
    const secret = process.env.CHANNEL_WEBHOOK_SECRET ?? "dev-shared-secret"
    if (
      typeof timestamp !== "string" ||
      !/^\d+$/.test(timestamp) ||
      typeof signature !== "string" ||
      !request.rawBody ||
      !verifySignature(secret, timestamp, request.rawBody.toString(), signature)
    )
      return reply.status(401).send({ error: "invalid_signature" })
    const event = channelEvent.parse(request.body)
    try {
      const status = await withInventory(this.db, (tx, p) => ingest(tx, p, code, event))
      return reply.status(status === "parked" ? 202 : 200).send({ status })
    } catch (error) {
      if (error instanceof DomainError && error.code === "room_unavailable")
        return reply.status(409).send({ error: "sold_out" })
      throw error
    }
  }
}
