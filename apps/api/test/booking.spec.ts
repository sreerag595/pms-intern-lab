import "reflect-metadata"
import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { NestFactory } from "@nestjs/core"
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify"
import { createDatabase } from "@pms/db"
import { addDays, todayIn } from "@pms/domain"
import { DomainExceptionFilter } from "../src/common/domain-exception.filter"
import { signPayload } from "../src/common/signature"

const url = process.env.DATABASE_URL ?? "postgres://pms:pms@localhost:5433/pms"
const { client: q } = createDatabase(url)
const online = await q`select 1`.then(
  () => true,
  () => false,
)
const code = "LAB" + randomUUID().slice(0, 12)
const guest = { name: code, email: code.toLowerCase() + "@example.test" }
const day = (i: number) => addDays(todayIn("Asia/Kolkata"), i)
let app: NestFastifyApplication
let roomTypeId: number, roomId: number
const post = (url: string, payload: object | string, headers: Record<string, string> = {}) =>
  app.inject({ method: "POST", url, payload, headers: { "content-type": "application/json", ...headers } })
const book = (start: number, end: number, extra: object = {}, key?: string) =>
  post(
    "/api/bookings",
    { roomTypeId, guest, source: "walkin", checkIn: day(start), checkOut: day(end), ...extra },
    key ? { "idempotency-key": key } : {},
  )
const action = (id: string, verb: string) => post("/api/bookings/" + id + "/" + verb, {})
const block = (start: number) =>
  post("/api/room-blocks", { roomId, startsOn: day(start), endsOn: day(start + 1), reason: "Repair" })
const hook = (id: string, ref: string, verb = "created", start = 50) => {
  const body = JSON.stringify(
    {
      event_id: code + id,
      event_type: "reservation." + verb,
      occurred_at: new Date().toISOString(),
      payload: {
        external_ref: code + ref,
        guest: { ...guest, email: "ota" + guest.email },
        room_type_code: code,
        check_in: day(start),
        check_out: day(start + 1),
      },
    },
    null,
    2,
  )
  const ts = String(Math.floor(Date.now() / 1000))
  return post("/webhooks/channel/booking_com", body, {
    "x-channel-timestamp": ts,
    "x-channel-signature": signPayload(process.env.CHANNEL_WEBHOOK_SECRET ?? "dev-shared-secret", ts, body),
  })
}
beforeAll(async () => {
  if (!online) return
  process.env.DATABASE_URL = url
  const { AppModule } = await import("../src/app.module")
  app = await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter(), {
    logger: false,
    rawBody: true,
  })
  app.useGlobalFilters(new DomainExceptionFilter())
  await app.init()
  const [type] =
    await q`insert into room_types(property_id,code,name) select id,${code},${code} from properties order by id limit 1 returning *`
  roomTypeId = type!.id
  const [room] =
    await q`insert into rooms(property_id,room_type_id,number) values(${type!.property_id},${roomTypeId},${code}) returning id`
  roomId = room!.id
})
afterAll(async () => {
  if (app) await app.close()
  if (roomId)
    await q.begin(async (sql) => {
      await sql`delete from booking_events where booking_id in (select id from bookings where room_id=${roomId})`
      await sql`delete from bookings where room_id=${roomId}`
      await sql`delete from room_blocks where room_id=${roomId}`
      await sql`delete from rooms where id=${roomId}`
      await sql`delete from room_types where id=${roomTypeId}`
      await sql`delete from guests where name=${code}`
      await sql`delete from idempotency_keys where key=${code}`
      await sql`delete from channel_events where event_id like ${code + "%"}`
    })
  await q.end()
})
describe.skipIf(!online)("one-room inventory", () => {
  it("uses local calendar days and rejects invalid stays", async () => {
    expect(todayIn("Asia/Kolkata", new Date("2026-01-01T19:00Z"))).toBe("2026-01-02")
    for (const [a, b] of [
      [1, 1],
      [2, 1],
      [-1, 2],
      [1, 32],
      [366, 367],
    ] as const) {
      const res = await book(a, b)
      expect(res.statusCode).toBe(422)
      expect(res.json().details[0].path).toBeTruthy()
    }
    expect((await book(1, 2, { roomTypeId: 2147483647 })).statusCode).toBe(404)
  })
  it("serializes competing stays and releases checkout day", async () => {
    const results = await Promise.all([book(2, 4), book(2, 4)])
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409])
    expect(results.find((r) => r.statusCode === 409)!.json().error).toBe("room_unavailable")
    expect((await book(4, 5)).statusCode).toBe(201)
    expect((await block(4)).statusCode).toBe(409)
    expect((await block(5)).statusCode).toBe(201)
    expect((await book(5, 6)).statusCode).toBe(409)
    const days = await app.inject({
      method: "GET",
      url: `/api/availability?roomTypeId=${roomTypeId}&from=${day(3)}&to=${day(7)}`,
    })
    expect(days.json().map((d: { available: number }) => d.available)).toEqual([0, 0, 0, 1])
  })
  it("replays one response and audits only valid transitions", async () => {
    const results = await Promise.all([book(10, 11, {}, code), book(10, 11, {}, code)])
    expect(results[0].json()).toEqual(results[1].json())
    const id = results[0].json().id
    expect((await action(id, "check-out")).json().details.allowed).toContain("checked_in")
    expect((await action(id, "check-in")).statusCode).toBe(200)
    expect((await action(id, "check-in")).statusCode).toBe(409)
    expect((await action(id, "check-out")).statusCode).toBe(200)
    expect(
      (await q`select type from booking_events where booking_id=${id} order by id`).map((e) => e.type),
    ).toEqual(["created", "checked_in", "checked_out"])
  })
  it("commits expiry even when confirmation fails", async () => {
    const id = (await book(12, 13, { hold: true })).json().id
    await q`update bookings set hold_expires_at=now()-interval '1 minute' where id=${id}`
    expect((await action(id, "confirm")).statusCode).toBe(409)
    expect((await q`select status from bookings where id=${id}`)[0]!.status).toBe("cancelled")
    expect((await book(12, 13)).statusCode).toBe(201)
  })
  it("authenticates, parks, replays and ignores late changes", async () => {
    expect((await post("/webhooks/channel/booking_com", {})).statusCode).toBe(401)
    expect((await hook("cancel", "a", "cancelled")).statusCode).toBe(202)
    const retries = await Promise.all(Array.from({ length: 5 }, () => hook("create", "a")))
    expect(retries.map((r) => r.json().status).sort()).toEqual(["applied", ...Array(4).fill("duplicate")])
    expect((await q`select status from bookings where external_ref=${code + "a"}`)[0]!.status).toBe(
      "cancelled",
    )
    expect((await hook("late", "a", "modified")).json()).toEqual({ status: "ignored" })
  })
  it("sells the last room once and reuses the channel guest", async () => {
    const batch = await Promise.all([1, 2, 3, 4].map((i) => hook("b" + i, "b" + i, "created", 60)))
    expect(batch.map((r) => r.statusCode).sort()).toEqual([200, 409, 409, 409])
    for (const r of batch.filter((r) => r.statusCode === 409)) expect(r.json()).toEqual({ error: "sold_out" })
    expect(await q`select id from guests where email=${"ota" + guest.email}`).toHaveLength(1)
  })

  it("serializes maintenance against new arrivals", async () => {
    const results = await Promise.all([block(75), book(75, 76)])
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409])
  })
  it("allows a live hold to confirm and only cancels once", async () => {
    const id = (await book(80, 81, { hold: true })).json().id
    expect((await action(id, "confirm")).json().status).toBe("confirmed")
    const cancellations = await Promise.all([action(id, "cancel"), action(id, "cancel")])
    expect(cancellations.map((r) => r.statusCode).sort()).toEqual([200, 409])
  })
  it("accepts the limits and rejects impossible dates", async () => {
    expect((await book(365, 395)).statusCode).toBe(201)
    expect((await book(90, 91, { checkIn: "2027-02-29" })).statusCode).toBe(422)
    const id = (await book(90, 91)).json().id
    expect((await action(id, "no-show")).json().status).toBe("no_show")
  })
  it("moves an active channel booking and releases the old dates", async () => {
    expect((await hook("m1", "move", "created", 95)).json().status).toBe("applied")
    expect((await hook("m2", "move", "modified", 96)).json().status).toBe("applied")
    expect((await book(95, 96)).statusCode).toBe(201)
    expect((await book(96, 97)).statusCode).toBe(409)
  })
})
