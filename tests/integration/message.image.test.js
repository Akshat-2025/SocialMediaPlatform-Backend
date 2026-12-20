/**
 * Phase 7 Integration & Compatibility Tests: Chat Image Sharing (Backend Only)
 *
 * Covers:
 * 1. Successful image upload & image-message creation (JPEG, PNG, WebP)
 * 2. Image-only messages and captions (valid, whitespace, >2000 chars)
 * 3. Validation & security:
 *    - Missing file / unexpected field name
 *    - Disallowed MIME types (PDF, video, GIF, SVG)
 *    - Spoofed MIME type (non-image magic bytes claiming image/jpeg)
 *    - File exceeding configured size limit (5MB)
 *    - Unauthenticated requests (401)
 *    - Invalid conversationId (400), non-existent conversation (404), non-participant (403)
 *    - Arbitrary remote URLs ignored/rejected
 * 4. Failure & rollback handling:
 *    - Cloudinary upload failure (502, no DB create, no socket broadcast, no secret leak)
 *    - Message.create failure after upload (Cloudinary asset cleaned up, no socket broadcast)
 *    - conversation.save failure after Message.create (Message deleted + Cloudinary cleaned up, no socket broadcast)
 *    - Idempotency via clientMessageId (retry + concurrent duplicate-key race)
 * 5. Socket.IO integration (message:new & inbox:update emitted only after persistence, URL + metadata only)
 * 6. Compatibility with message history, text messages, replies, reactions, delivery status, read receipts, and inbox previews
 */

const request = require("supertest");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");

jest.mock("../../src/config/cloudinary");
jest.mock("../../src/models/User.model");
jest.mock("../../src/models/Conversation.model");
jest.mock("../../src/models/Message.model");

const cloudinaryMock = require("../../src/config/cloudinary");
const User = require("../../src/models/User.model");
const Conversation = require("../../src/models/Conversation.model");
const Message = require("../../src/models/Message.model");
const { initSocket, onlineUsers, typingTimers } = require("../../src/sockets/index");
const { CHAT_IMAGE_MAX_BYTES } = require("../../src/middleware/uploadChatImage.middleware");
const { makeQuery } = require("../helpers/mockQuery");

const app = require("../../src/app");

const USER_ONE_ID = new mongoose.Types.ObjectId().toString();
const USER_TWO_ID = new mongoose.Types.ObjectId().toString();
const OUTSIDER_ID = new mongoose.Types.ObjectId().toString();
const CONV_ID = new mongoose.Types.ObjectId().toString();
const MSG_ID = new mongoose.Types.ObjectId().toString();
const TEXT_MSG_ID = new mongoose.Types.ObjectId().toString();
const IMG_MSG_ID = new mongoose.Types.ObjectId().toString();

const fakeUserOne = {
  _id: USER_ONE_ID,
  username: "userone",
  fullName: "User One",
  avatar: { url: "", publicId: "" },
};

const fakeUserTwo = {
  _id: USER_TWO_ID,
  username: "usertwo",
  fullName: "User Two",
  avatar: { url: "", publicId: "" },
};

// Minimal valid magic-byte buffers matching src/utils/detectMediaType.js
const JPEG_BUFFER = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
const PNG_BUFFER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const WEBP_BUFFER = Buffer.concat([
  Buffer.from("RIFF", "ascii"),
  Buffer.from([0, 0, 0, 0]),
  Buffer.from("WEBP", "ascii"),
]);
const MP4_BUFFER = Buffer.concat([
  Buffer.from([0, 0, 0, 0x20]),
  Buffer.from("ftyp", "ascii"),
  Buffer.from("isom", "ascii"),
]);
const EXE_BUFFER = Buffer.from("MZ\x90\x00This is not an image executable", "ascii");

const authCookie = (userId = USER_ONE_ID) => {
  const token = jwt.sign({ id: userId }, process.env.JWT_SECRET, { expiresIn: "15m" });
  return `${process.env.JWT_COOKIE_NAME}=${token}`;
};

const makeOwnedConversation = (overrides = {}) => ({
  _id: CONV_ID,
  participants: [USER_ONE_ID, USER_TWO_ID],
  lastMessage: null,
  lastMessageAt: null,
  save: jest.fn().mockResolvedValue(true),
  ...overrides,
});

beforeEach(() => {
  jest.clearAllMocks();
  onlineUsers.clear();
  typingTimers.clear();
  app.set("io", null);

  User.findById.mockReturnValue(makeQuery(fakeUserOne));
  cloudinaryMock.__nextUploadResult = {
    secure_url: `https://res.cloudinary.com/demo/image/upload/v1/social-media/messages/${CONV_ID}/msg_123.jpg`,
    public_id: `social-media/messages/${CONV_ID}/msg_123`,
    width: 1080,
    height: 720,
    format: "jpg",
    bytes: 54321,
  };
  cloudinaryMock.uploader.destroy.mockResolvedValue({ result: "ok" });
});

describe("Phase 7 – POST /api/messages/conversations/:conversationId/messages/image", () => {
  describe("Authentication & Conversation Authorization", () => {
    it("returns 401 when request is unauthenticated", async () => {
      const res = await request(app)
        .post(`/api/messages/conversations/${CONV_ID}/messages/image`)
        .attach("image", JPEG_BUFFER, { filename: "photo.jpg", contentType: "image/jpeg" });

      expect(res.status).toBe(401);
      expect(cloudinaryMock.uploader.upload_stream).not.toHaveBeenCalled();
    });

    it("returns 400 when conversationId is not a valid ObjectId (before upload)", async () => {
      const res = await request(app)
        .post("/api/messages/conversations/not-a-valid-id/messages/image")
        .set("Cookie", authCookie(USER_ONE_ID))
        .attach("image", JPEG_BUFFER, { filename: "photo.jpg", contentType: "image/jpeg" });

      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/invalid conversation id/i);
      expect(cloudinaryMock.uploader.upload_stream).not.toHaveBeenCalled();
    });

    it("returns 404 when conversation does not exist", async () => {
      Conversation.findById.mockResolvedValue(null);

      const res = await request(app)
        .post(`/api/messages/conversations/${CONV_ID}/messages/image`)
        .set("Cookie", authCookie(USER_ONE_ID))
        .attach("image", JPEG_BUFFER, { filename: "photo.jpg", contentType: "image/jpeg" });

      expect(res.status).toBe(404);
      expect(cloudinaryMock.uploader.upload_stream).not.toHaveBeenCalled();
    });

    it("returns 403 when user is not a conversation participant and skips Cloudinary upload", async () => {
      Conversation.findById.mockResolvedValue({
        _id: CONV_ID,
        participants: [USER_TWO_ID, OUTSIDER_ID],
      });

      const res = await request(app)
        .post(`/api/messages/conversations/${CONV_ID}/messages/image`)
        .set("Cookie", authCookie(USER_ONE_ID))
        .attach("image", JPEG_BUFFER, { filename: "photo.jpg", contentType: "image/jpeg" });

      expect(res.status).toBe(403);
      expect(res.body.message).toMatch(/not part of this conversation/i);
      expect(cloudinaryMock.uploader.upload_stream).not.toHaveBeenCalled();
      expect(Message.create).not.toHaveBeenCalled();
    });
  });

  describe("File, Format, Size, and Payload Validation", () => {
    beforeEach(() => {
      Conversation.findById.mockResolvedValue(makeOwnedConversation());
    });

    it("returns 400 when no image file is provided (even if remote URL is sent in body)", async () => {
      const res = await request(app)
        .post(`/api/messages/conversations/${CONV_ID}/messages/image`)
        .set("Cookie", authCookie(USER_ONE_ID))
        .send({
          imageUrl: "https://evil.example.com/arbitrary.jpg",
          content: "Try remote URL",
        });

      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/no image file provided/i);
      expect(cloudinaryMock.uploader.upload_stream).not.toHaveBeenCalled();
      expect(Message.create).not.toHaveBeenCalled();
    });

    it("returns 400 when unexpected multipart field name is used", async () => {
      const res = await request(app)
        .post(`/api/messages/conversations/${CONV_ID}/messages/image`)
        .set("Cookie", authCookie(USER_ONE_ID))
        .attach("file", JPEG_BUFFER, { filename: "photo.jpg", contentType: "image/jpeg" });

      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
      expect(cloudinaryMock.uploader.upload_stream).not.toHaveBeenCalled();
    });

    it.each([
      ["video/mp4", "clip.mp4", MP4_BUFFER],
      ["application/pdf", "doc.pdf", Buffer.from("%PDF-1.4 fake pdf content")],
      ["image/gif", "anim.gif", Buffer.from("GIF89a......")],
      ["image/svg+xml", "xss.svg", Buffer.from("<svg><script>alert(1)</script></svg>")],
    ])("rejects disallowed MIME type %s", async (contentType, filename, buf) => {
      const res = await request(app)
        .post(`/api/messages/conversations/${CONV_ID}/messages/image`)
        .set("Cookie", authCookie(USER_ONE_ID))
        .attach("image", buf, { filename, contentType });

      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
      expect(cloudinaryMock.uploader.upload_stream).not.toHaveBeenCalled();
      expect(Message.create).not.toHaveBeenCalled();
    });

    it("rejects spoofed MIME type when magic bytes are not a valid image (e.g. .exe renamed to .jpg)", async () => {
      const res = await request(app)
        .post(`/api/messages/conversations/${CONV_ID}/messages/image`)
        .set("Cookie", authCookie(USER_ONE_ID))
        .attach("image", EXE_BUFFER, { filename: "malware.jpg", contentType: "image/jpeg" });

      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/unsupported or unrecognized image/i);
      expect(cloudinaryMock.uploader.upload_stream).not.toHaveBeenCalled();
      expect(Message.create).not.toHaveBeenCalled();
    });

    it("rejects video magic bytes disguised with image/jpeg MIME type", async () => {
      const res = await request(app)
        .post(`/api/messages/conversations/${CONV_ID}/messages/image`)
        .set("Cookie", authCookie(USER_ONE_ID))
        .attach("image", MP4_BUFFER, { filename: "video.jpg", contentType: "image/jpeg" });

      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/unsupported or unrecognized image/i);
      expect(cloudinaryMock.uploader.upload_stream).not.toHaveBeenCalled();
    });

    it("rejects an image exceeding the configured server size limit (5MB)", async () => {
      const oversized = Buffer.concat([
        JPEG_BUFFER,
        Buffer.alloc(CHAT_IMAGE_MAX_BYTES + 1024),
      ]);

      const res = await request(app)
        .post(`/api/messages/conversations/${CONV_ID}/messages/image`)
        .set("Cookie", authCookie(USER_ONE_ID))
        .attach("image", oversized, { filename: "huge.jpg", contentType: "image/jpeg" });

      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/exceeds the 5MB limit/i);
      expect(cloudinaryMock.uploader.upload_stream).not.toHaveBeenCalled();
      expect(Message.create).not.toHaveBeenCalled();
    });

    it("rejects captions exceeding 2000 characters before calling Cloudinary", async () => {
      const res = await request(app)
        .post(`/api/messages/conversations/${CONV_ID}/messages/image`)
        .set("Cookie", authCookie(USER_ONE_ID))
        .field("content", "a".repeat(2001))
        .attach("image", JPEG_BUFFER, { filename: "photo.jpg", contentType: "image/jpeg" });

      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/validation failed/i);
      expect(cloudinaryMock.uploader.upload_stream).not.toHaveBeenCalled();
    });
  });

  describe("Successful Image Upload, Message Creation & Socket.IO Broadcast", () => {
    it.each([
      ["JPEG", "photo.jpg", "image/jpeg", JPEG_BUFFER],
      ["PNG", "shot.png", "image/png", PNG_BUFFER],
      ["WebP", "pic.webp", "image/webp", WEBP_BUFFER],
    ])(
      "uploads %s image-only message, persists metadata, updates conversation, and broadcasts via Socket.IO",
      async (_label, filename, contentType, buffer) => {
        const conv = makeOwnedConversation();
        Conversation.findById.mockResolvedValue(conv);

        const createdAt = new Date();
        Message.create.mockImplementation(async (doc) => ({
          _id: IMG_MSG_ID,
          ...doc,
          createdAt,
          populate: jest.fn().mockResolvedValue(true),
        }));

        const emitMock = jest.fn();
        const ioMock = { to: jest.fn().mockReturnValue({ emit: emitMock }) };
        app.set("io", ioMock);

        const res = await request(app)
          .post(`/api/messages/conversations/${CONV_ID}/messages/image`)
          .set("Cookie", authCookie(USER_ONE_ID))
          .attach("image", buffer, { filename, contentType });

        expect(res.status).toBe(201);
        expect(res.body.success).toBe(true);
        expect(res.body.message.messageType).toBe("image");
        expect(res.body.message.content).toBe("");
        expect(res.body.message.image).toEqual(
          expect.objectContaining({
            url: cloudinaryMock.__nextUploadResult.secure_url,
            publicId: cloudinaryMock.__nextUploadResult.public_id,
            width: 1080,
            height: 720,
          })
        );

        // Controlled Cloudinary upload options (scoped folder, unique id, no overwrite)
        const uploadOptions = cloudinaryMock.uploader.upload_stream.mock.calls[0][0];
        expect(uploadOptions.folder).toBe(`social-media/messages/${CONV_ID}`);
        expect(uploadOptions.public_id).toMatch(/^msg_/);
        expect(uploadOptions.resource_type).toBe("image");
        expect(uploadOptions.overwrite).toBe(false);
        expect(uploadOptions.unique_filename).toBe(true);

        // Sender identity comes from authenticated user, delivery/read initialized for sender
        expect(Message.create).toHaveBeenCalledWith(
          expect.objectContaining({
            conversation: CONV_ID,
            sender: USER_ONE_ID,
            messageType: "image",
            content: "",
            readBy: [USER_ONE_ID],
            deliveredTo: [USER_ONE_ID],
          })
        );

        // Conversation metadata updated
        expect(conv.lastMessage).toBe(IMG_MSG_ID);
        expect(conv.lastMessageAt).toEqual(createdAt);
        expect(conv.save).toHaveBeenCalled();

        // Broadcasted to other participant only, containing URL/metadata (not binary buffer)
        expect(ioMock.to).toHaveBeenCalledWith(`user:${USER_TWO_ID}`);
        expect(ioMock.to).not.toHaveBeenCalledWith(`user:${USER_ONE_ID}`);
        expect(emitMock).toHaveBeenCalledWith(
          "message:new",
          expect.objectContaining({
            conversationId: CONV_ID,
            message: expect.objectContaining({
              messageType: "image",
              image: expect.objectContaining({
                url: cloudinaryMock.__nextUploadResult.secure_url,
              }),
            }),
          })
        );
        expect(emitMock).toHaveBeenCalledWith("inbox:update", {
          conversationId: CONV_ID,
          lastMessageAt: createdAt,
        });
      }
    );

    it("supports image message with caption and ignores client-supplied image URLs", async () => {
      Conversation.findById.mockResolvedValue(makeOwnedConversation());

      Message.create.mockImplementation(async (doc) => ({
        _id: IMG_MSG_ID,
        ...doc,
        createdAt: new Date(),
        populate: jest.fn().mockResolvedValue(true),
      }));

      const res = await request(app)
        .post(`/api/messages/conversations/${CONV_ID}/messages/image`)
        .set("Cookie", authCookie(USER_ONE_ID))
        .field("content", "  Sunset from the balcony  ")
        .field("imageUrl", "https://evil.example.com/spoof.jpg")
        .attach("image", PNG_BUFFER, { filename: "sunset.png", contentType: "image/png" });

      expect(res.status).toBe(201);
      expect(res.body.message.content).toBe("Sunset from the balcony");
      expect(res.body.message.image.url).toBe(cloudinaryMock.__nextUploadResult.secure_url);
      expect(res.body.message.image.url).not.toContain("evil.example.com");
    });

    it("supports replying to an existing message when sending an image", async () => {
      Conversation.findById.mockResolvedValue(makeOwnedConversation());
      Message.findById.mockResolvedValue({
        _id: TEXT_MSG_ID,
        conversation: CONV_ID,
        sender: USER_TWO_ID,
        content: "Send me the pic!",
      });

      const populateMock = jest.fn().mockResolvedValue(true);
      Message.create.mockImplementation(async (doc) => ({
        _id: IMG_MSG_ID,
        ...doc,
        createdAt: new Date(),
        populate: populateMock,
      }));

      const res = await request(app)
        .post(`/api/messages/conversations/${CONV_ID}/messages/image`)
        .set("Cookie", authCookie(USER_ONE_ID))
        .field("replyTo", TEXT_MSG_ID)
        .field("content", "Here it is!")
        .attach("image", JPEG_BUFFER, { filename: "pic.jpg", contentType: "image/jpeg" });

      expect(res.status).toBe(201);
      expect(Message.create).toHaveBeenCalledWith(
        expect.objectContaining({
          replyTo: TEXT_MSG_ID,
          messageType: "image",
        })
      );
      expect(populateMock).toHaveBeenCalledWith({
        path: "replyTo",
        select: "messageType content image sender createdAt",
        populate: { path: "sender", select: "username fullName avatar" },
      });
    });
  });

  describe("Idempotency (clientMessageId)", () => {
    it("returns existing message on retry without re-uploading to Cloudinary or broadcasting", async () => {
      Conversation.findById.mockResolvedValue(makeOwnedConversation());

      const existingMsg = {
        _id: IMG_MSG_ID,
        conversation: CONV_ID,
        sender: USER_ONE_ID,
        messageType: "image",
        content: "Retried caption",
        image: {
          url: "https://res.cloudinary.com/demo/image/upload/v1/existing.jpg",
          publicId: "social-media/messages/existing",
        },
        clientMessageId: "client-retry-1",
        populate: jest.fn().mockResolvedValue(true),
      };
      Message.findOne.mockResolvedValue(existingMsg);

      const emitMock = jest.fn();
      app.set("io", { to: jest.fn().mockReturnValue({ emit: emitMock }) });

      const res = await request(app)
        .post(`/api/messages/conversations/${CONV_ID}/messages/image`)
        .set("Cookie", authCookie(USER_ONE_ID))
        .field("clientMessageId", "client-retry-1")
        .field("content", "Retried caption")
        .attach("image", JPEG_BUFFER, { filename: "photo.jpg", contentType: "image/jpeg" });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.message._id).toBe(IMG_MSG_ID);
      expect(cloudinaryMock.uploader.upload_stream).not.toHaveBeenCalled();
      expect(Message.create).not.toHaveBeenCalled();
      expect(emitMock).not.toHaveBeenCalled();
    });

    it("cleans up newly uploaded asset if concurrent duplicate-key race occurs on clientMessageId", async () => {
      Conversation.findById.mockResolvedValue(makeOwnedConversation());

      const winnerMsg = {
        _id: IMG_MSG_ID,
        conversation: CONV_ID,
        sender: USER_ONE_ID,
        messageType: "image",
        image: { url: "https://res.cloudinary.com/demo/image/upload/v1/winner.jpg", publicId: "winner" },
        populate: jest.fn().mockResolvedValue(true),
      };

      Message.findOne
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(winnerMsg);

      const dupError = new Error("E11000 duplicate key");
      dupError.code = 11000;
      Message.create.mockRejectedValue(dupError);

      const res = await request(app)
        .post(`/api/messages/conversations/${CONV_ID}/messages/image`)
        .set("Cookie", authCookie(USER_ONE_ID))
        .field("clientMessageId", "race-key-1")
        .attach("image", JPEG_BUFFER, { filename: "photo.jpg", contentType: "image/jpeg" });

      expect(res.status).toBe(200);
      expect(res.body.message._id).toBe(IMG_MSG_ID);
      expect(cloudinaryMock.uploader.destroy).toHaveBeenCalledWith(
        cloudinaryMock.__nextUploadResult.public_id,
        { resource_type: "image" }
      );
      expect(cloudinaryMock.uploader.destroy).not.toHaveBeenCalledWith("winner", expect.anything());
    });
  });

  describe("Cloudinary & Database Failure Handling", () => {
    it("returns 502 without leaking credentials when Cloudinary upload fails, and does not create or broadcast", async () => {
      Conversation.findById.mockResolvedValue(makeOwnedConversation());

      cloudinaryMock.uploader.upload_stream.mockImplementationOnce((_opts, cb) => {
        const { Writable } = require("stream");
        const sink = new Writable({
          write(_chunk, _enc, done) {
            done();
          },
        });
        sink.on("finish", () => {
          cb(new Error("Invalid api_secret or Cloudinary outage"));
        });
        return sink;
      });

      const emitMock = jest.fn();
      app.set("io", { to: jest.fn().mockReturnValue({ emit: emitMock }) });

      const res = await request(app)
        .post(`/api/messages/conversations/${CONV_ID}/messages/image`)
        .set("Cookie", authCookie(USER_ONE_ID))
        .attach("image", JPEG_BUFFER, { filename: "photo.jpg", contentType: "image/jpeg" });

      expect(res.status).toBe(502);
      expect(res.body.success).toBe(false);
      expect(res.body.message).toBe("Failed to upload image, please try again");
      expect(JSON.stringify(res.body)).not.toMatch(/api_secret/i);
      expect(Message.create).not.toHaveBeenCalled();
      expect(emitMock).not.toHaveBeenCalled();
    });

    it("cleans up newly uploaded Cloudinary asset and skips Socket.IO broadcast if Message.create fails", async () => {
      Conversation.findById.mockResolvedValue(makeOwnedConversation());
      Message.create.mockRejectedValue(new Error("MongoDB write failure"));

      const emitMock = jest.fn();
      app.set("io", { to: jest.fn().mockReturnValue({ emit: emitMock }) });

      const res = await request(app)
        .post(`/api/messages/conversations/${CONV_ID}/messages/image`)
        .set("Cookie", authCookie(USER_ONE_ID))
        .attach("image", JPEG_BUFFER, { filename: "photo.jpg", contentType: "image/jpeg" });

      expect(res.status).toBe(500);
      expect(cloudinaryMock.uploader.destroy).toHaveBeenCalledTimes(1);
      expect(cloudinaryMock.uploader.destroy).toHaveBeenCalledWith(
        cloudinaryMock.__nextUploadResult.public_id,
        { resource_type: "image" }
      );
      expect(emitMock).not.toHaveBeenCalled();
    });

    it("rolls back persisted message and cleans up Cloudinary asset if conversation.save fails", async () => {
      const conv = makeOwnedConversation({
        save: jest.fn().mockRejectedValue(new Error("Conversation save failure")),
      });
      Conversation.findById.mockResolvedValue(conv);
      Message.create.mockResolvedValue({
        _id: IMG_MSG_ID,
        conversation: CONV_ID,
        sender: USER_ONE_ID,
        messageType: "image",
        createdAt: new Date(),
        populate: jest.fn(),
      });
      Message.deleteOne = jest.fn().mockResolvedValue({ deletedCount: 1 });

      const emitMock = jest.fn();
      app.set("io", { to: jest.fn().mockReturnValue({ emit: emitMock }) });

      const res = await request(app)
        .post(`/api/messages/conversations/${CONV_ID}/messages/image`)
        .set("Cookie", authCookie(USER_ONE_ID))
        .attach("image", JPEG_BUFFER, { filename: "photo.jpg", contentType: "image/jpeg" });

      expect(res.status).toBe(500);
      expect(Message.deleteOne).toHaveBeenCalledWith({ _id: IMG_MSG_ID });
      expect(cloudinaryMock.uploader.destroy).toHaveBeenCalledWith(
        cloudinaryMock.__nextUploadResult.public_id,
        { resource_type: "image" }
      );
      expect(emitMock).not.toHaveBeenCalled();
    });
  });

  describe("Compatibility with History, Text Messages, Replies, Reactions, Delivery & Read Receipts", () => {
    it("GET /messages returns image messages alongside text messages with pagination, replyTo image previews, and reactions", async () => {
      Conversation.findById.mockResolvedValue(makeOwnedConversation());

      const fakeMessages = [
        {
          _id: TEXT_MSG_ID,
          conversation: CONV_ID,
          sender: fakeUserTwo,
          messageType: "text",
          content: "Awesome pic!",
          image: null,
          replyTo: {
            _id: IMG_MSG_ID,
            messageType: "image",
            content: "",
            image: {
              url: "https://res.cloudinary.com/demo/image/upload/v1/social-media/messages/pic.jpg",
              publicId: "social-media/messages/pic",
            },
            sender: fakeUserOne,
            createdAt: new Date(),
          },
          reactions: [{ user: fakeUserOne, emoji: "👍" }],
          deliveredTo: [USER_TWO_ID, USER_ONE_ID],
          readBy: [USER_TWO_ID, USER_ONE_ID],
          createdAt: new Date(),
        },
        {
          _id: IMG_MSG_ID,
          conversation: CONV_ID,
          sender: fakeUserOne,
          messageType: "image",
          content: "",
          image: {
            url: "https://res.cloudinary.com/demo/image/upload/v1/social-media/messages/pic.jpg",
            publicId: "social-media/messages/pic",
          },
          reactions: [{ user: fakeUserTwo, emoji: "❤️" }],
          deliveredTo: [USER_ONE_ID, USER_TWO_ID],
          readBy: [USER_ONE_ID, USER_TWO_ID],
          createdAt: new Date(Date.now() - 1000),
        },
      ];

      Message.find.mockReturnValue(makeQuery(fakeMessages));
      Message.countDocuments.mockReturnValue(makeQuery(2));

      const res = await request(app)
        .get(`/api/messages/conversations/${CONV_ID}/messages?page=1&limit=20`)
        .set("Cookie", authCookie(USER_ONE_ID));

      expect(res.status).toBe(200);
      expect(res.body.messages).toHaveLength(2);
      expect(res.body.messages[0].replyTo.messageType).toBe("image");
      expect(res.body.messages[0].replyTo.image.url).toContain("pic.jpg");
      expect(res.body.messages[1].messageType).toBe("image");
      expect(res.body.messages[1].reactions[0].emoji).toBe("❤️");
    });

    it("allows reacting to an image message via HTTP", async () => {
      Conversation.findById.mockResolvedValue(makeOwnedConversation());
      const imageMessage = {
        _id: IMG_MSG_ID,
        conversation: CONV_ID,
        messageType: "image",
        image: { url: "https://res.cloudinary.com/demo/image/upload/v1/pic.jpg", publicId: "pic" },
        reactions: [],
        save: jest.fn().mockResolvedValue(true),
        populate: jest.fn().mockResolvedValue(true),
      };
      Message.findOne.mockResolvedValue(imageMessage);

      const res = await request(app)
        .post(`/api/messages/conversations/${CONV_ID}/messages/${IMG_MSG_ID}/reactions`)
        .set("Cookie", authCookie(USER_TWO_ID))
        .send({ emoji: "🔥" });

      expect(res.status).toBe(200);
      expect(res.body.action).toBe("add");
      expect(imageMessage.reactions[0].emoji).toBe("🔥");
    });

    it("marks an image message as read via PATCH /read", async () => {
      User.findById.mockReturnValue(makeQuery(fakeUserTwo));
      Conversation.findById.mockResolvedValue(makeOwnedConversation());
      Message.find.mockReturnValue({
        select: jest.fn().mockResolvedValue([
          { _id: IMG_MSG_ID, sender: USER_ONE_ID },
        ]),
      });
      Message.updateMany.mockResolvedValue({ modifiedCount: 1 });

      const emitMock = jest.fn();
      const ioMock = { to: jest.fn().mockReturnValue({ emit: emitMock }) };
      app.set("io", ioMock);

      const res = await request(app)
        .patch(`/api/messages/conversations/${CONV_ID}/read`)
        .set("Cookie", authCookie(USER_TWO_ID));

      expect(res.status).toBe(200);
      expect(Message.updateMany).toHaveBeenCalledWith(
        { _id: { $in: [IMG_MSG_ID] } },
        { $addToSet: { readBy: USER_TWO_ID, deliveredTo: USER_TWO_ID } }
      );
      expect(ioMock.to).toHaveBeenCalledWith(`user:${USER_ONE_ID}`);
      expect(emitMock).toHaveBeenCalledWith("message:status", {
        conversationId: CONV_ID,
        messageIds: [IMG_MSG_ID],
        status: "read",
        byUserId: USER_TWO_ID,
      });
    });

    it("supports Socket.IO message:delivered acknowledgement for an image message", async () => {
      const handlers = {};
      const ioToEmit = jest.fn();
      const socket = {
        id: "sock-2",
        userId: USER_TWO_ID,
        join: jest.fn(),
        leave: jest.fn(),
        to: jest.fn().mockReturnValue({ emit: jest.fn() }),
        emit: jest.fn(),
        on: jest.fn((evt, fn) => {
          handlers[evt] = fn;
        }),
      };
      const io = {
        use: jest.fn(),
        on: jest.fn((evt, fn) => {
          if (evt === "connection") fn(socket);
        }),
        emit: jest.fn(),
        to: jest.fn().mockReturnValue({ emit: ioToEmit }),
      };

      Conversation.find.mockResolvedValue([]);
      initSocket(io);

      Message.findById.mockReturnValue({
        select: jest.fn().mockResolvedValue({
          _id: IMG_MSG_ID,
          conversation: CONV_ID,
          sender: USER_ONE_ID,
          deliveredTo: [USER_ONE_ID],
        }),
      });
      Conversation.findOne.mockResolvedValue(makeOwnedConversation());
      Message.updateOne = jest.fn().mockResolvedValue({ modifiedCount: 1 });

      const ack = jest.fn();
      await handlers["message:delivered"]({ messageId: IMG_MSG_ID }, ack);

      expect(Message.updateOne).toHaveBeenCalledWith(
        { _id: IMG_MSG_ID },
        { $addToSet: { deliveredTo: USER_TWO_ID } }
      );
      expect(io.to).toHaveBeenCalledWith(`user:${USER_ONE_ID}`);
      expect(ioToEmit).toHaveBeenCalledWith("message:status", {
        conversationId: CONV_ID,
        messageIds: [IMG_MSG_ID],
        status: "delivered",
        byUserId: USER_TWO_ID,
      });
      expect(ack).toHaveBeenCalledWith({ success: true });
    });

    it("GET /conversations selects messageType and image for lastMessage preview", async () => {
      const populateMock = jest.fn().mockReturnThis();
      const queryObj = {
        sort: jest.fn().mockReturnThis(),
        skip: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        populate: populateMock,
        then: (resolve) =>
          resolve([
            {
              _id: CONV_ID,
              participants: [fakeUserOne, fakeUserTwo],
              lastMessage: {
                _id: IMG_MSG_ID,
                messageType: "image",
                content: "",
                image: {
                  url: "https://res.cloudinary.com/demo/image/upload/v1/pic.jpg",
                  publicId: "pic",
                },
                sender: USER_ONE_ID,
                createdAt: new Date(),
              },
              lastMessageAt: new Date(),
              toObject() {
                return { ...this };
              },
            },
          ]),
      };

      Conversation.find.mockReturnValue(queryObj);
      Conversation.countDocuments.mockResolvedValue(1);
      Message.aggregate.mockResolvedValue([]);

      const res = await request(app)
        .get("/api/messages/conversations")
        .set("Cookie", authCookie(USER_ONE_ID));

      expect(res.status).toBe(200);
      expect(populateMock).toHaveBeenCalledWith(
        "lastMessage",
        "messageType content image sender createdAt readBy deliveredTo"
      );
      expect(res.body.conversations[0].lastMessage.messageType).toBe("image");
    });

    it("ordinary text messaging via POST /messages remains unaffected", async () => {
      Conversation.findById.mockResolvedValue(makeOwnedConversation());
      Message.create.mockImplementation(async (doc) => ({
        _id: TEXT_MSG_ID,
        ...doc,
        createdAt: new Date(),
        populate: jest.fn().mockResolvedValue(true),
      }));

      const res = await request(app)
        .post(`/api/messages/conversations/${CONV_ID}/messages`)
        .set("Cookie", authCookie(USER_ONE_ID))
        .send({ content: "Ordinary text still works" });

      expect(res.status).toBe(201);
      expect(res.body.message.content).toBe("Ordinary text still works");
    });
  });
});

