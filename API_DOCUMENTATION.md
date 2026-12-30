# API Documentation (`API_DOCUMENTATION.md`)

AutoShare exposes:
1. **Versioned API (`/api/v1/*`)**: Standardized response envelope, strict validation, pagination, idempotency, matching, fare consent, lifecycle transitions, and safety endpoints.
2. **Legacy API (`/api/*`)**: Preserved unchanged in request/response contract for backward compatibility with existing clients and tests.
3. **Operational Probes**: `GET /health` and `GET /ready`.
4. **Real-Time Endpoints**: `GET /api/events` (SSE) and `GET /ws` (native WebSocket upgrade).

---

## Standardized v1 Response Envelope

Success:
```json
{
  "success": true,
  "data": {},
  "error": null,
  "meta": { "page": 1, "limit": 20, "total": 42, "totalPages": 3 }
}
```

Error:
```json
{
  "success": false,
  "data": null,
  "error": { "code": "VALIDATION_ERROR", "message": "Human-readable message" }
}
```

Authentication:
- `Authorization: Bearer <token>` header (recommended for API clients & tabs)
- `autoshare_session` `HttpOnly; SameSite=Lax` cookie (automatic in browser; `Secure` when `SECURE_COOKIES=true`)

---

## Operational Endpoints
| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/health` | Liveness check (`status`, `uptimeSeconds`, `connections`) |
| `GET` | `/ready` | Readiness check verifying live SQLite query and `schemaVersion` |

---

## API v1 Endpoints (`/api/v1`)

### Authentication
| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `POST` | `/api/v1/auth/register` | No | Register user (`name`, `identifier`, `password`) |
| `POST` | `/api/v1/auth/login` | No | Login and issue session token + cookie |
| `POST` | `/api/v1/auth/logout` | Optional | Revoke current session and clear cookie |
| `GET` | `/api/v1/auth/me` | Yes | Current user profile & rating summary |
| `POST` | `/api/v1/auth/phone/request-otp` | Yes | Generate hashed OTP verification challenge |
| `POST` | `/api/v1/auth/phone/verify-otp` | Yes | Verify OTP (`phone`, `otp`) and mark phone verified |

### Ride Requests & Lifecycle
| Method | Path | Auth | Notes |
| --- | --- | --- | --- |
| `POST` | `/api/v1/rides/request` | Yes | Supports `Idempotency-Key` header, optional coords (`pickupLat/Lng`, `destLat/Lng`), `splitMode` (`equal`/`distance`), `departureTime`. Automatically runs matching and persists top proposals. |
| `GET` | `/api/v1/rides` | Yes | Query params: `page`, `limit`, `source`, `destination`, `status` (`open`/`full`/`closed`/`all`/`mine`). |
| `GET` | `/api/v1/rides/:id` | Yes | Ride detail including audit `events`. |
| `GET` | `/api/v1/rides/:id/status` | Yes | Lightweight status, `rideRef`, `lifecycleState`, and recent events. |
| `GET` | `/api/v1/rides/:id/share` | Yes | Privacy-safe shareable summary (excludes PIN, credentials, precise coords). |
| `POST` | `/api/v1/rides/:id/join` | Yes | Submit pending join request. |
| `POST` | `/api/v1/rides/:id/respond` | Yes | Author accepts/rejects `{ passengerId, decision }`. |
| `POST` | `/api/v1/rides/:id/confirm` | Yes | Author transitions ride to `CONFIRMED` and assigns unique `ridePin`. |
| `POST` | `/api/v1/rides/:id/start` | Yes | Author transitions ride to `IN_PROGRESS`. |
| `POST` | `/api/v1/rides/:id/complete` | Yes | Author transitions ride to `COMPLETED` (terminal state). |
| `POST` | `/api/v1/rides/:id/cancel` | Yes | Author cancels ride; passenger leaves & triggers fare recalculation with consent flags. |

### Matching & Fare
| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/api/v1/matches` | Yes | List user's match proposals. Add `?rideId=<id>&persist=true` to compute matches for a ride. |
| `POST` | `/api/v1/matches/:id/accept` | Yes | Accept match proposal (atomically confirms group when all members accept). |
| `POST` | `/api/v1/matches/:id/reject` | Yes | Reject match proposal. |
| `POST` | `/api/v1/fare/estimate` | Yes | Estimate total fare and equal/distance-weighted split breakdown. |
| `POST` | `/api/v1/fare-agreements/:id/accept` | Yes | Confirm increased fare share after co-rider cancellation. |
| `POST` | `/api/v1/fare-agreements/:id/decline` | Yes | Decline increased fare share and leave the ride. |

### Private Chats
| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/api/v1/chats` | Yes | List private 1-on-1 threads scoped to current user (batched, no N+1). |
| `GET` | `/api/v1/messages?room=dm:<rideId>:<passengerId>` | Yes | Fetch messages for an authorized private thread. |
| `POST` | `/api/v1/messages` | Yes | Send message `{ roomKey, text }`. |

### Passenger Safety
| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `POST` | `/api/v1/safety/reports` | Yes | Submit passenger report (`reportedUserId`, `rideId`, `category`, `description`). |
| `GET` | `/api/v1/safety/blocks` | Yes | List blocked users. |
| `POST` | `/api/v1/safety/blocks` | Yes | Block a user (`blockedUserId`, `reason`). |
| `DELETE` | `/api/v1/safety/blocks/:userId` | Yes | Unblock a user. |
| `GET` | `/api/v1/safety/emergency-contacts` | Yes | List emergency contacts (max 5). |
| `POST` | `/api/v1/safety/emergency-contacts` | Yes | Add emergency contact (`name`, `phone`, `relation`). |
| `DELETE` | `/api/v1/safety/emergency-contacts/:id` | Yes | Delete emergency contact. |

---

## Legacy Endpoints (`/api/*`)
All original endpoints remain functional:
- `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`
- `GET /api/events` (SSE)
- `GET /api/rides`, `POST /api/rides`, `POST /api/rides/:id/request` (`/join`), `POST /api/rides/:id/respond`, `POST /api/rides/:id/leave`, `DELETE /api/rides/:id`
- `POST /api/ratings`
- `GET /api/chats`, `GET /api/messages`, `POST /api/messages`
