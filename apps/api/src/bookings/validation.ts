import { MAX_BOOKING_HORIZON_DAYS, MAX_STAY_NIGHTS } from "@pms/contracts"
import { nightsBetween, todayIn } from "@pms/domain"
import { DomainError } from "../common/domain-error"

export function invalid(path: string, message: string): never {
  throw new DomainError("validation_error", message, 422, [{ path, message }])
}

export function validateStay(checkIn: string, checkOut: string, timezone: string) {
  const advance = nightsBetween(todayIn(timezone), checkIn)
  const nights = nightsBetween(checkIn, checkOut)
  if (advance < 0 || advance > MAX_BOOKING_HORIZON_DAYS)
    invalid("checkIn", `Choose today or the next ${MAX_BOOKING_HORIZON_DAYS} days`)
  if (nights < 1 || nights > MAX_STAY_NIGHTS)
    invalid("checkOut", `Stay must be 1 to ${MAX_STAY_NIGHTS} nights`)
  return nights
}
