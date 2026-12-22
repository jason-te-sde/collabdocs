# API

The REST routes of the web app. The collab server's socket protocol is in [design/0003-collab-server.md](design/0003-collab-server.md) and [design/0005-y-protocols-over-socket-io.md](design/0005-y-protocols-over-socket-io.md).

A route that reads a body takes JSON and answers `415` to any other `Content-Type`. A caller who is not a member of a document gets `404`, the same answer as for a document that does not exist.

| Route                                             | Needs                  | Does                                                        |
| ------------------------------------------------- | ---------------------- | ----------------------------------------------------------- |
| `POST /api/register`                              | nothing                | create a password account (same answer for a taken address) |
| `POST /api/verify-email`                          | nothing (a token)      | confirm an address with the token from the mail             |
| `POST /api/verify-email/resend`                   | a session              | send the caller a new verification link                     |
| `POST /api/documents`                             | a session              | create a document; the caller owns it                       |
| `GET /api/documents`                              | a session              | the documents the caller is a member of                     |
| `GET /api/documents/:id`                          | `read`                 | one document and the caller's role                          |
| `PATCH /api/documents/:id`                        | `write`                | rename                                                      |
| `DELETE /api/documents/:id`                       | `delete`               | delete, with its memberships and data                       |
| `GET /api/documents/:id/memberships`              | `read`                 | list members (with emails) and pending invitations          |
| `POST /api/documents/:id/memberships`             | `share`                | invite an address by email (always 202)                     |
| `PATCH /api/documents/:id/memberships/:uid`       | `change-role`          | change a member's role                                      |
| `DELETE /api/documents/:id/memberships/:uid`      | `change-role`, or self | remove a member, or leave                                   |
| `DELETE /api/documents/:id/invitations/:inviteId` | `change-role`          | withdraw a pending invitation                               |
| `POST /api/documents/:id/collab-token`            | `read`                 | a signed token for the collab server                        |

The role model and the token are described in [SECURITY.md](../SECURITY.md) and [docs/design/0002-roles-and-tokens.md](design/0002-roles-and-tokens.md).
