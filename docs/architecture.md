# Architecture

How CollabDocs is put together: its goals, what version 0.1.0 contains, how an edit travels, how the editor behaves, and the security model in brief. Each decision has a record in [design/](design).

## Goals

The project is built to deliver four things. Goals 1 and 2 are measured by the load test, and the numbers, with how many editors typed in each run and what they do and do not show, are in [Performance](results.md#performance). Goals 3 and 4 have tests that run in CI.

1. Yjs CRDT sync over Socket.IO with a latency under 100 ms. Defined as: with 50 editors on loopback, the p95, over every (edit, receiving editor) pair, of the time from one client's write to each other client applying it.
2. 50 or more people editing one document at once, with live cursors and presence (the Yjs awareness protocol).
3. Every route and every WebSocket event protected, with OAuth and password sign-in and role-based permissions. Both halves are done and tested: the REST routes and the socket server.
4. Lighthouse performance and accessibility of 92 or more, with Tailwind and Radix UI, enforced in CI. Done: see [Lighthouse](results.md#lighthouse).

## What is in version 0.1.0

Version 0.1.0 is the first release ([CHANGELOG](../CHANGELOG.md)). It contains:

- an npm workspaces monorepo: `apps/web` (Next.js, App Router), `apps/collab` (the collab server) and `packages/shared`;
- the PostgreSQL schema and migrations, with the ownership and membership rules enforced by the database;
- sign-in with GitHub OAuth and with email and password (Auth.js), email verification, rate limits;
- the role model (`owner`, `editor`, `viewer`), `can(role, action)`, and the REST routes for documents and memberships, each checking the session and the role;
- the signed, short-lived collaboration token that the socket server requires;
- the collab server: Yjs sync and awareness over Socket.IO, a role check on every event, persistence (an update log compacted into snapshots), several instances behind Redis, and configurable limits;
- the editor: TipTap bound to a Yjs document, remote cursors and a presence list, a connection indicator, read-only mode for viewers, edits kept in IndexedDB and merged on reconnect, pages for sign-in, the document list and sharing (Tailwind and Radix UI);
- Playwright end-to-end tests with two or three real browsers, and an axe-core accessibility check on the pages;
- a property test that random concurrent edits, delivered late, out of order and across a disconnect, always converge (against a real server);
- the sync-latency load test, on loopback, across a data center's network and coast to coast over the public internet, with the clients on one machine or three, with its protocol written down before the first run and its results committed ([Performance](results.md#performance));
- CI, including a Lighthouse gate (performance and accessibility of at least 0.92) and a check that every number in the Performance sections of the README and [results.md](results.md) is in a committed results file.

## Data flow

```mermaid
flowchart LR
  subgraph Browser
    UI["TipTap editor + Yjs doc<br/>(IndexedDB copy)"]
  end
  subgraph Web["apps/web (Next.js)"]
    Pages["Pages, Auth.js sessions"]
    API["REST API: documents, memberships,<br/>collab-token"]
  end
  subgraph Collab["apps/collab (Socket.IO), one or more instances"]
    Sock["Handshake: token + membership<br/>Every event: can(role, action)"]
    Mem["Y.Doc per open document"]
  end
  PG[("PostgreSQL<br/>users, documents, memberships,<br/>update log, snapshots")]
  RD[("Redis<br/>signed relay, membership messages,<br/>connection counters, rate limits")]

  UI -- "HTTPS: pages, REST" --> Pages
  UI -- "HTTPS" --> API
  UI == "WebSocket: sync + awareness<br/>(y-protocols)" ==> Sock
  API -- "signed 5-minute token" --> UI
  API --> PG
  API -- "membership changes (HMAC)" --> RD
  Sock --> Mem
  Mem -- "append update, compact into snapshot" --> PG
  Sock -- "membership lookup" --> PG
  Mem <-- "relay frames (HMAC)" --> RD
```

The browser gets a page and a collaboration token from the web app, then opens one Socket.IO connection per document to the collab server. The server checks the token and the membership in the database when the socket connects, and the role again on every message. An accepted update is applied to the server's copy of the document and sent at once to the other sockets on that instance; it is appended to the update log in PostgreSQL right after, and only once that commit has succeeded is it relayed, through Redis, to the other collab instances. Why each piece is the way it is: [docs/design](design) (0001 monorepo and Socket.IO, 0002 roles and tokens, 0003 the collab server, 0004 the editor client, 0005 y-protocols over Socket.IO, 0006 the update log and snapshots, 0007 the Redis relay and its trust model).

## The editor

![Ada's browser, with Grace's selection and Linus's cursor shown live, each with a name, and the presence list naming all three](images/editor-two-cursors.png)

The screenshot is Ada's browser, one of three Playwright browsers in the same document. Grace has a word selected and Linus has his cursor at the end of the last line; both appear live, in their own colour, with their name, and the presence list above the text names everyone in the document. To produce them again, run `SCREENSHOTS=1 npm run test:e2e -- screenshots` (see [development.md](development.md#end-to-end-tests)).

| Sharing                                                                                                   | Offline                                                                                                                         |
| --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| ![The share dialog: invite by email with a role, change a role, remove a member](images/share-dialog.png) | ![Grace is offline: the status line says her edits are saved on this device and will sync when she is back](images/offline.png) |

- **Roles in the page.** A viewer's editor is not editable, has no toolbar and sends nothing to the server (the server would refuse it anyway). An editor can invite people; only the owner can change roles or remove members. A role change takes effect in the open page: the server closes the socket, the client asks for a new token and reconnects with the new role.
- **Offline.** The browser going offline closes the socket at once. Edits stay in the local Y.Doc and in IndexedDB (one database per user and document, deleted when the server says the user has no access any more), so they survive a reload too. When the connection returns, the sync handshake sends them and both sides converge; nothing is overwritten, because Yjs merges per character.
- **Connection states.** Connecting, connected, syncing, reconnecting, offline (with a note when there are unsynced edits) and no access. The indicator is a polite live region.
- **Reconnecting** is done by the client, with a fresh collaboration token on every attempt and exponential backoff with jitter (see [0004](design/0004-editor-client.md)).

## Security model

Every REST route checks the session and the role; the collab server verifies a signed 5-minute token and the database membership when a socket connects, and `can(role, action)` on every event after that, so a viewer cannot write and a removed member stops writing within about a second. A caller who is not a member of a document gets the same 404 as for a document that does not exist. Passwords are hashed with argon2id, sign-in and registration are rate limited, invitations and registration answer the same for every address, and messages on Redis are signed so that access to Redis alone cannot inject an update or disconnect a user. What is left, by design, is listed in the [known limits](../SECURITY.md#known-limits-of-this-version). The full model: [SECURITY.md](../SECURITY.md).
