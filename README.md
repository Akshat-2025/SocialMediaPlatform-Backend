# Social Media Backend

Node.js/Express backend, built MVC-style. Feature-complete: auth (with refresh tokens),
posts (+ likes/comments, edit), follow, notifications, direct messages, search, and
security hardening (rate limiting, NoSQL-injection/HPP protection).

## Stack
Express · MongoDB Atlas (Mongoose) · JWT access + refresh tokens (httpOnly cookies) · bcrypt ·
Multer + Cloudinary · Zod · Helmet · CORS · Morgan · Socket.io · express-rate-limit ·
express-mongo-sanitize · hpp

## Structure
```
src/
  config/       # db.js, cloudinary.js
  controllers/  # auth, post, user, notification, message, search controllers
  middleware/   # auth (protect + optionalAuth), validate, upload, rateLimit, error
  models/       # User, Post, Comment, Notification, Conversation, Message
  routes/       # auth, post, user, notification, message, search routes
  sockets/      # index.js (JWT-authenticated socket layer, per-user rooms, typing relay)
  validations/  # auth, post, message (Zod schemas)
  utils/        # generateToken.js (access+refresh), hashToken.js, notify.js
  app.js        # Express app (middleware + routes)
  server.js     # entry point (HTTP + Socket.io + DB connect)
```

## Setup
```bash
npm install
cp .env.example .env   # fill in MONGO_URI, JWT secrets, CLOUDINARY_* etc.
npm run dev             # nodemon
```

## Auth: access + refresh tokens
- **Access token** (`JWT_COOKIE_NAME`, default `token`) — short-lived (15m default), sent on
  every request, read by `protect`/`optionalAuth`.
- **Refresh token** (`JWT_REFRESH_COOKIE_NAME`, default `refreshToken`) — long-lived (30d
  default), scoped to `path: /api/auth` so it's never sent on regular API calls, and stored
  server-side as a SHA-256 hash on the user (`User.refreshTokens`, capped at 5 — roughly
  5 active devices).
- **`POST /api/auth/refresh`** — rotates the refresh token: the used one is deleted from the
  store and a new access+refresh pair is issued. A refresh token that isn't found in the
  store (already rotated, or logged out) is rejected — the frontend should call this
  endpoint when a request comes back 401, then retry once.
- **`POST /api/auth/logout`** — revokes the specific refresh token's hash and clears both
  cookies.

## API

| Method | Route                | Auth | Description                          |
|--------|-----------------------|------|---------------------------------------|
| POST   | /api/auth/register    | No   | Create account, sets access+refresh cookies |
| POST   | /api/auth/login       | No   | Login, sets access+refresh cookies    |
| POST   | /api/auth/refresh     | No   | Rotate refresh token, issue new pair  |
| POST   | /api/auth/logout      | No   | Revoke refresh token, clear cookies   |
| GET    | /api/auth/me          | Yes  | Get current logged-in user            |
| PATCH  | /api/auth/profile     | Yes  | Update `username` / `fullName` / `bio` |
| POST   | /api/auth/avatar      | Yes  | Upload avatar (`multipart/form-data`, field: `avatar`) → Cloudinary |
| DELETE | /api/auth/avatar      | Yes  | Remove current avatar                 |
| GET    | /api/health           | No   | Health check                          |

`register`/`login`/`refresh` are rate-limited (20 requests / 15 min per IP) via
`middleware/rateLimit.middleware.js`; the whole `/api` surface has a more generous limiter
(300 / 15 min) as a backstop.

### Posts & comments (all require auth)

| Method | Route                                  | Description                                  |
|--------|------------------------------------------|-----------------------------------------------|
| POST   | /api/posts                              | Create post (`content` + up to 4 `images`)    |
| GET    | /api/posts?page=&limit=                 | Paginated feed, newest first                  |
| GET    | /api/posts/user/:userId?page=&limit=    | Paginated posts by one user                   |
| GET    | /api/posts/:id                          | Get a single post                             |
| PATCH  | /api/posts/:id                          | Edit own post: `content`, `removeImageIds[]`, new `images` |
| DELETE | /api/posts/:id                          | Delete own post (cleans up Cloudinary images) |
| POST   | /api/posts/:id/like                     | Toggle like/unlike                            |
| GET    | /api/posts/:id/comments?page=&limit=    | Paginated comments, newest first              |
| POST   | /api/posts/:id/comments                 | Add a comment                                 |
| PATCH  | /api/posts/:postId/comments/:commentId  | Edit own comment                              |
| DELETE | /api/posts/:postId/comments/:commentId  | Delete own comment                            |

`POST`/`PATCH /api/posts` accept `multipart/form-data` when sending images (field name
`images`, max 4 total), or plain JSON with just `content` for text-only posts.

### Users & follow

| Method | Route                              | Auth      | Description                              |
|--------|--------------------------------------|-----------|-------------------------------------------|
| GET    | /api/users/:username                | Optional  | Public profile; includes `isFollowing` if logged in |
| POST   | /api/users/:id/follow                | Yes       | Toggle follow/unfollow (by user id)        |
| GET    | /api/users/:id/followers?page=&limit=| No        | Paginated followers list                   |
| GET    | /api/users/:id/following?page=&limit=| No        | Paginated following list                   |

### Search (all require auth)

| Method | Route                          | Description                                |
|--------|----------------------------------|------------------------------------------------|
| GET    | /api/search/users?q=&page=&limit= | Search by username / full name (case-insensitive) |
| GET    | /api/search/posts?q=&page=&limit= | Search post content (case-insensitive)     |

User input is regex-escaped before being used in the query, so special characters in `q`
can't break or hijack the search.

### Notifications (all require auth)

| Method | Route                        | Description                                    |
|--------|-------------------------------|--------------------------------------------------|
| GET    | /api/notifications?page=&limit= | Paginated list, newest first, includes `unreadCount` |
| PATCH  | /api/notifications/:id/read     | Mark one notification as read                  |
| PATCH  | /api/notifications/read-all     | Mark all as read                               |

Notifications are created for `like`, `comment`, and `follow` events (never for actions on
your own content) and pushed in real time over Socket.io to `user:<id>` as `notification:new`,
in addition to being saved for the REST endpoints above.

### Direct messages (all require auth via JWT cookie or `Authorization: Bearer <token>`)

| Method | Route                                                                 | Description                                                                 |
|--------|-----------------------------------------------------------------------|-----------------------------------------------------------------------------|
| GET    | `/api/messages/conversations?page=&limit=`                            | Paginated inbox (`limit` clamped 1..50), `lastMessage` preview, `unreadCount` |
| GET    | `/api/messages/conversations/search?q=&page=&limit=`                  | Search conversations by partner username/fullName + `suggestedUsers`        |
| POST   | `/api/messages/conversations/:userId`                                 | Get or create the 1:1 conversation with `:userId`                           |
| GET    | `/api/messages/conversations/:conversationId`                         | Get single conversation details + `unreadCount` (participants only)         |
| GET    | `/api/messages/conversations/:conversationId/messages?page=&limit=`   | Paginated message history (`limit` clamped 1..50), newest first, with `replyTo` and `reactions` |
| POST   | `/api/messages/conversations/:conversationId/messages`                | Send a text message (`{ content, replyTo?, clientMessageId? }`)             |
| POST   | `/api/messages/conversations/:conversationId/messages/image`          | Upload an image message (`multipart/form-data`: `image` file + optional `content`, `replyTo`, `clientMessageId`) |
| PATCH  | `/api/messages/conversations/:conversationId/read`                    | Mark unread messages from partners as delivered & read (`$addToSet`)        |
| POST   | `/api/messages/conversations/:conversationId/messages/:messageId/reactions` | Add or update caller's emoji reaction (`{ emoji }`, max 16 chars)    |
| PUT    | `/api/messages/conversations/:conversationId/messages/:messageId/reactions` | Add or update caller's emoji reaction (`{ emoji }`, max 16 chars)    |
| DELETE | `/api/messages/conversations/:conversationId/messages/:messageId/reactions` | Remove caller's own reaction                                         |

#### Message types, attachments, and responses
- **Text messages (`messageType: "text"`)**: Require non-empty `content` (trimmed, max 2000 chars); `image` is `null`.
- **Image messages (`messageType: "image"`)**: Accept a single `image` file (`image/jpeg`, `image/png`, `image/webp`) validated server-side by MIME type, magic-byte inspection (`src/utils/detectMediaType.js`), and size limit (`CHAT_IMAGE_MAX_MB`, default `5` MB). `content` is an optional caption (max 2000 chars). Uploaded to Cloudinary (`social-media/messages/<conversationId>/msg_<uuid>`); `image` stores `{ url, publicId, width, height, format, bytes }`. If DB persistence fails after upload, the newly uploaded Cloudinary asset is deleted.
- **Idempotency**: Passing an optional `clientMessageId` (max 100 chars) on HTTP text/image sends returns the existing message (`200 OK`) instead of creating duplicates or re-uploading.
- **Common error responses**: `400` (invalid ObjectId, validation failure, disallowed MIME/magic bytes, oversized file, cross-conversation `replyTo`), `401` (missing/invalid JWT), `403` (not a conversation participant), `404` (conversation/message/reaction not found), `502` (Cloudinary upload failure).

### Socket.io events

Client authenticates during handshake via HTTP-only JWT cookie (`JWT_COOKIE_NAME`, default `token`), `socket.handshake.auth.token`, or `Authorization: Bearer <token>`. On connect, each socket joins `user:<userId>` (personal room) and is tracked in the in-memory `onlineUsers` registry. `conversation:join` verifies conversation membership in MongoDB before joining `conv:<conversationId>`.

| Event | Direction | Payload |
|-------|-----------|---------|
| `conversation:join` / `conversation:leave` | client → server | `{ conversationId }` |
| `message:send` | client → server (with ack) | `{ conversationId, content, replyTo? }` → ack `{ success, message }` or `{ success: false, message }` |
| `message:new` | server → recipients | `{ conversationId, message }` (emitted only after MongoDB save succeeds) |
| `inbox:update` | server → recipients | `{ conversationId, lastMessageAt }` |
| `message:delivered` | client → server (with ack) | `{ messageId }` → ack `{ success }` |
| `message:status` | server → sender | `{ conversationId, messageIds, status: "delivered" \| "read", byUserId }` |
| `message:react` | client → server (with ack) | `{ conversationId, messageId, emoji }` (empty/null `emoji` removes reaction) |
| `message:reaction:remove` | client → server (with ack) | `{ conversationId, messageId }` |
| `message:reaction` | server → participants | `{ conversationId, messageId, reactions, userId, emoji, action }` |
| `typing:start` / `typing:stop` | client ↔ server | client sends `{ conversationId }`; server relays `{ conversationId, userId }` to partners (`TYPING_TIMEOUT_MS`, default `8000` ms) |
| `presence:update` | server → online partners | `{ userId, status: "online" \| "offline", lastSeen }` |
| `notification:new` | server → recipient | populated `Notification` document |

Auth uses httpOnly cookies (see "Auth: access + refresh tokens" above) or Bearer tokens, so browser clients should pass `credentials: "include"` / `withCredentials: true` and `CLIENT_URL` in `.env` must match the frontend origin.

### Environment Variables & Messaging Verification

- **Required/Supported Environment Variable Names**: `PORT`, `NODE_ENV`, `CLIENT_URL`, `MONGO_URI`, `JWT_SECRET`, `JWT_EXPIRES_IN`, `JWT_COOKIE_NAME`, `JWT_REFRESH_SECRET`, `JWT_REFRESH_EXPIRES_IN`, `JWT_REFRESH_COOKIE_NAME`, `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET`, `CHAT_IMAGE_MAX_MB`, `TYPING_TIMEOUT_MS`.
- **Running Automated Tests**: Run `npm test` inside `SocialMediaBackend`.
- **Verification Scope**:
  - *Automated Jest tests (mocked Mongoose models + mocked Cloudinary)* verify auth, conversation membership, validation, presence/typing, delivery/read receipts, reactions, replies, chat image upload/rollback logic, and regression checks.
  - *Real-service checks (live MongoDB Atlas, live Cloudinary upload/cleanup, live Socket.IO clients)* remain pending until executed against a dedicated test database.

## Status
All originally scoped backend modules are built and hardened: **auth (+ refresh tokens),
posts (+ likes/comments/edit), follow, notifications, direct messages, search, rate limiting
& injection protection.** This backend is feature-complete for the frontend build to start
against.

## Design notes
- `utils/notify.js` centralizes notification creation + real-time emit (skips self-notifications
  automatically) — reused for `like`, `comment`, `follow` events.
- `src/sockets/index.js` joins every connected socket to a `user:<id>` room on connect —
  any controller can emit directly to a specific user via `io.to(`user:${id}`).emit(...)`;
  the same room is used for `notification:new` and `message:new`.
- Refresh tokens are stored as SHA-256 hashes (`utils/hashToken.js`), never in plaintext, and
  rotated on every use — reusing an old (already-rotated) refresh token is rejected outright,
  which limits the blast radius of a leaked token to one request.
- Conversations are 1:1 only (`participants` array of exactly 2), looked up via
  `{ participants: { $all: [a, b], $size: 2 } }` so there's never more than one conversation
  per pair of users. Group chats would need a small schema change (drop the `$size: 2`, add
  a `name`/`isGroup` field).
- Follow/unfollow uses `$addToSet`/`$pull` on the existing `followers`/`following` arrays on
  `User` (atomic, avoids race conditions) rather than loading + mutating the array in JS.
- Posts store `likes` as a `User` ref array and `commentsCount` as a denormalized counter for
  fast feed rendering; comments live in their own collection (`Comment.model.js`), keyed by `post`.
- Search uses simple case-insensitive regex, fine at small-to-medium scale; a MongoDB Atlas
  Search index (or `$text` index) would be the next step if search volume/relevance matters.
- `app.set("trust proxy", 1)` is set for correct client IPs behind Render/Vercel-style proxies
  (needed for both `express-rate-limit` and `secure` cookies to behave correctly in production).
- Every list endpoint (`feed`, `comments`, `followers`, `notifications`, `conversations`,
  `messages`, `search`) follows the same `?page=&limit=` pagination shape, capped at 50 per page.
