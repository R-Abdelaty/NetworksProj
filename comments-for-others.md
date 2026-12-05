# Comments for others

These messages are from Ramy's commits on the `ramy/db` branch (`server/store/schema.sql`, `server/store/db.js`, `tests/db-test.js`).

Date: 5 December 2026

---

## For Hemida

- Please add `better-sqlite3` to `package.json` (`npm install better-sqlite3`). `db.js` needs it.
- Please add a `.gitignore` with `node_modules/` and `data/`. The database file `data/chat.db` is created automatically the first time the server starts and should not be committed.

## For everyone

I added two functions that are **not** in the AGENTS.md contract. Nothing that was already there changed; these are extra.

- `userExists(username) -> boolean`: lets the hub reject a direct message to a user who doesn't exist.
- `getUserGroups(username) -> [{ groupId, name, members }]`: lets a phone that was offline learn about groups created while it was away. Without it, `sync` returns the group's messages but the phone never learns the group's name or members. Each item has the same shape as a `group_info` body.

## For Hemida and Justin (hub and groups)

- `createGroup(name, members)` throws an error with `code: 'UNKNOWN_USER'` if any member isn't registered. The hub should catch it and send an `error` envelope back.
- Include the creator in `members` when calling `createGroup`; it doesn't add them automatically. Repeated names are dropped.
- The hub must set `env.from` from the token (`userFromToken`) **before** calling `saveMessage`. `db.js` stores whatever `from` it is given.
- `saveMessage` returns `{ seq, serverTs, duplicate }`. If `duplicate` is `true`, re-send the ack with those same values and **do not** deliver the message again.

## How to test

```
node tests/db-test.js
```

It uses a throwaway in-memory database, so it never touches `data/chat.db`.
