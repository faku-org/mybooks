# 0001 — No ORM

Status: accepted (2026-10-26)

House ARCHITECTURE defaults to `bun:sqlite` + Drizzle. The PoC spec closes "SQLite, no ORM". The schema is small
(`server/db/schema.sql`), every write goes through one module and every legend read through another, and the SQL in
`reader-view.ts` is the spoiler firewall itself: it reads better as plain SQL a reviewer can check line by line.

Revisit if the app grows a GraphQL API with many entity types.
