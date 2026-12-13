import { Inject, Injectable } from "@nestjs/common"
import { addDays, eachNight } from "@pms/domain"
import type { Database } from "@pms/db"
import { DRIZZLE } from "../db.module"
import { inventory, withInventory } from "./inventory"
import { invalid } from "./validation"

@Injectable()
export class AvailabilityService {
  constructor(@Inject(DRIZZLE) private readonly db: Database) {}

  async forRange(roomTypeId: number, from: string, to: string) {
    if (from >= to) invalid("to", "End must follow start")
    return withInventory(this.db, async (tx, p) => {
      const { total, free } = await inventory(tx, p.id, roomTypeId)
      return eachNight(from, to).map((date) => ({
        date,
        total,
        available: free(date, addDays(date, 1)).length,
      }))
    })
  }
}
