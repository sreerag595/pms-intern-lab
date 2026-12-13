# Booking guarantees

The lab has one property. I chose to serialize inventory work for that property in PostgreSQL. This keeps the front desk, maintenance and channel manager consistent across API processes. It also means requests for unrelated rooms can queue behind each other. The trade-off suits a small property, but I would measure lock wait times before using it for a large hotel.

## Why isn't SELECT ... FOR UPDATE enough when choosing a free room?

If two requests search for conflicting bookings and find none, there is no booking row to lock. Both can choose the same room. Even a query that locks candidate rooms can use an availability snapshot taken before it waited.

In `apps/api/src/bookings/inventory.ts`, `withInventory` locks the existing property row first. The next statements read stays and blocks after the lock is acquired. Under PostgreSQL's default READ COMMITTED isolation they see the previous holder's commit. The transaction keeps the lock until its own commit. Moving the availability read before the lock or using an older transaction snapshot would break that reasoning.

## What if the process crashes between the booking and its event?

`StayWriter.save` and `transition` write the booking and its audit entry through the same transaction. Expiration also records each cancellation in that transaction. A crash before commit rolls back both writes when the connection closes. A crash after commit leaves both durable, even if the response never reached the client. Writing the audit through a separate database connection or scheduling it after commit could leave a booking without its history.

## How does a hold expire without cron?

A hold gets a deadline using HOLD_TTL_MINUTES (30). After taking the lock, `withInventory` cancels overdue holds and records the reason before checking availability or applying an action. The requested operation runs inside a savepoint. If confirmation fails with a domain conflict, only that operation rolls back. The outer transaction commits the expiration before returning 409.

An idle hotel can still have expired hold rows. The next inventory operation, including a booking list or availability read, cleans them up. Simply hiding those rows in the UI would leave the database constraint blocking the room. This also assumes API clocks agree.

## Why keep the exclusion constraints?

The service chooses a suitable room and can explain conflicts. PostgreSQL enforces the final same-table guarantee even if another writer skips the service. The existing bookings_no_overlap and room_blocks_no_overlap constraints stay in place. The API maps exclusion violations (23P01) to 409.

Neither constraint compares bookings with maintenance blocks. Both paths use the same property lock and `inventory().free` check. A separate writer that skips the lock could still place maintenance across a stay.

## Other guarantees and failure cases

- **Dates and availability.** The contracts check real calendar dates. `validation.ts` uses the property's local date and shared limits of 30 nights and 365 days ahead. UTC midnight can give the wrong day in Kolkata. Strict overlap comparisons let a new guest arrive on checkout day. Counting the end date would lose a night. Availability counts free in-service rooms per night under the lock. Another request can book after the read, and different rooms can be free on different nights. Creation checks one room for the entire stay.
- **Property boundary.** The first property by ID is the implicit hotel. Reads and allocations scope room types to it. A missing or foreign type returns 404. Looking up a category by ID alone would expose another hotel's inventory.
- **Actions.** The service reads current status after acquiring the lock. The domain transition table rejects invalid or repeated actions with 409 and the allowed destinations. Checking a cached status before waiting could allow two successful check-ins.
- **Front-desk retries.** The key, parsed request hash and original response commit with the booking. A concurrent retry waits and gets the stored result. Reusing a key for different input returns 409. Without a key, two requests may legitimately book two available rooms.
- **Channel retries.** The controller verifies the timestamp and original body together with the shared HMAC secret. Reformatting JSON before verification changes the signature. The unique channel and event ID pair in `channel_events` prevents duplicate processing. A failed allocation rolls back the receipt and returns 409 sold_out, so it can be retried. Deleting receipts removes duplicate protection.
- **Event order.** `channel/ingest.ts` parks unknown references. Creation replays pending events for the same channel and reference in occurrence order before returning. An earlier cancellation still applies. A modification older than an applied event or targeting a cancelled stay is ignored. Asynchronous replay could briefly expose a confirmed booking after its cancellation. Modification ordering relies on the sender's clock.
- **Guests.** Under the same lock, channel creation reuses the first guest matching a case-insensitive email or exact trimmed phone. A concurrent lookup outside that lock could create duplicates. Different phone formats can miss a match, and shared contact details can identify the wrong person.

## Local checks

Run `pnpm typecheck` and `pnpm test` with a migrated, seeded PostgreSQL database. The API tests skip if PostgreSQL is unreachable. `apps/api/test/booking.spec.ts` creates a temporary one-room category to force contention. With the API running, `pnpm demo` resets demo data and checks the three original defects. Use a disposable database for the demo.
