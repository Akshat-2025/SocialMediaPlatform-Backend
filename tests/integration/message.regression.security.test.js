/**
 * Phase 8 Regression & Security Audit Tests (Mocked DB & Cloudinary)
 *
 * Verifies cross-phase security boundaries, bug fixes, error handling,
 * idempotency, and input validation across Phases 1–7.
 */

const request = require("supertest");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");

jest.mock("../../src/config/cloudinary");
jest.mock("../../src/models/User.model");
jest.mock("../../src/models/Conversation.model");
jest.mock("../../src/models/Message.model");

const User = require("../../src/models/User.model");
const Conversation = require("../../src/models/Conversation.model");
const Message = require("../../src/models/Message.model");
const { initSocket, onlineUsers, typingTimers } = require("../../src/sockets/index");
const { makeQuery } = require("../helpers/mockQuery");

const app = require("../../src/app");

const USER_ONE_ID = new mongoose.Types.ObjectId().toString();
const USER_TWO_ID = new mongoose.Types.ObjectId().toString();
const OUTSIDER_ID = new mongoose.Types.ObjectId().toString();
const CONV_ID = new mongoose.Types.ObjectId().toString();
const MSG_ID = new mongoose.Types.ObjectId().toString();

const fakeUserOne = {
  _id: USER_ONE_ID,
  username: "userone",
  fullName: "User One",
  avatar: { url: "", publicId: "" },
};

const authCookie = (userId = USER_ONE_ID) => {
  const token = jwt.sign({ id: userId }, process.env.JWT_SECRET, { expiresIn: "15m" });
  return `${process.env.JWT_COOKIE_NAME}=${token}`;
};

beforeEach(() => {
  jest.clearAllMocks();
  onlineUsers.clear();
  typingTimers.clear();
  app.set("io", null);
  User.findById.mockReturnValue(makeQuery(fakeUserOne));
});

describe("Phase 8 – Regression Fixes", () => {
  it("clamps negative limit to 1 in GET /conversations and GET /conversations/search", async () => {
    Conversation.find.mockReturnValue(makeQuery([]));
    Conversation.countDocuments.mockResolvedValue(0);
    Message.aggregate.mockResolvedValue([]);

    const inboxRes = await request(app)
      .get("/api/messages/conversations?page=-2&limit=-10")
      .set("Cookie", authCookie(USER_ONE_ID));

    expect(inboxRes.status).toBe(200);
    expect(inboxRes.body.pagination).toMatchObject({ page: 1, limit: 1 });

    User.find.mockReturnValue(makeQuery([]));
    const searchRes = await request(app)
      .get("/api/messages/conversations/search?q=alice&page=-3&limit=-5")
      .set("Cookie", authCookie(USER_ONE_ID));

    expect(searchRes.status).toBe(200);
    expect(searchRes.body.pagination).toMatchObject({ page: 1, limit: 1 });
  });

  it("rolls back created text message and skips Socket.IO broadcast if conversation.save() fails", async () => {
    Conversation.findById.mockResolvedValue({
      _id: CONV_ID,
      participants: [USER_ONE_ID, USER_TWO_ID],
      save: jest.fn().mockRejectedValue(new Error("Conversation save failure")),
    });
    Message.create.mockResolvedValue({
      _id: MSG_ID,
      conversation: CONV_ID,
      sender: USER_ONE_ID,
      content: "Will roll back",
      createdAt: new Date(),
      populate: jest.fn(),
    });
    Message.deleteOne = jest.fn().mockResolvedValue({ deletedCount: 1 });

    const emitMock = jest.fn();
    app.set("io", { to: jest.fn().mockReturnValue({ emit: emitMock }) });

    const res = await request(app)
      .post(`/api/messages/conversations/${CONV_ID}/messages`)
      .set("Cookie", authCookie(USER_ONE_ID))
      .send({ content: "Will roll back" });

    expect(res.status).toBe(500);
    expect(Message.deleteOne).toHaveBeenCalledWith({ _id: MSG_ID });
    expect(emitMock).not.toHaveBeenCalled();
  });

  it("handles null and non-object payloads safely in Socket.IO conversation:join and conversation:leave", async () => {
    const handlers = {};
    const socket = {
      id: "sock-1",
      userId: USER_ONE_ID,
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
      to: jest.fn().mockReturnValue({ emit: jest.fn() }),
    };

    Conversation.find.mockResolvedValue([]);
    initSocket(io);

    await expect(handlers["conversation:join"](null)).resolves.toBeUndefined();
    await expect(handlers["conversation:join"]("bad")).resolves.toBeUndefined();
    await expect(handlers["conversation:join"]({ conversationId: "not-an-id" })).resolves.toBeUndefined();
    expect(() => handlers["conversation:leave"](null)).not.toThrow();
    expect(() => handlers["conversation:leave"](123)).not.toThrow();

    expect(Conversation.findOne).not.toHaveBeenCalled();
    expect(socket.leave).not.toHaveBeenCalled();
  });
});

describe("Phase 8 – Security & Access Control Audit Across Messaging Endpoints", () => {
  it("rejects unauthenticated requests across all messaging endpoints with 401", async () => {
    const endpoints = [
      ["get", "/api/messages/conversations"],
      ["get", "/api/messages/conversations/search?q=test"],
      ["post", `/api/messages/conversations/${USER_TWO_ID}`],
      ["get", `/api/messages/conversations/${CONV_ID}`],
      ["get", `/api/messages/conversations/${CONV_ID}/messages`],
      ["post", `/api/messages/conversations/${CONV_ID}/messages`],
      ["post", `/api/messages/conversations/${CONV_ID}/messages/image`],
      ["patch", `/api/messages/conversations/${CONV_ID}/read`],
      ["post", `/api/messages/conversations/${CONV_ID}/messages/${MSG_ID}/reactions`],
      ["put", `/api/messages/conversations/${CONV_ID}/messages/${MSG_ID}/reactions`],
      ["delete", `/api/messages/conversations/${CONV_ID}/messages/${MSG_ID}/reactions`],
    ];

    for (const [method, url] of endpoints) {
      const res = await request(app)[method](url);
      expect(res.status).toBe(401);
    }
  });

  it("blocks non-participants from reading, sending, reacting, or marking read (403)", async () => {
    Conversation.findById.mockResolvedValue({
      _id: CONV_ID,
      participants: [USER_TWO_ID, OUTSIDER_ID],
    });

    const checks = [
      request(app).get(`/api/messages/conversations/${CONV_ID}`).set("Cookie", authCookie(USER_ONE_ID)),
      request(app).get(`/api/messages/conversations/${CONV_ID}/messages`).set("Cookie", authCookie(USER_ONE_ID)),
      request(app)
        .post(`/api/messages/conversations/${CONV_ID}/messages`)
        .set("Cookie", authCookie(USER_ONE_ID))
        .send({ content: "Inject attempt" }),
      request(app)
        .patch(`/api/messages/conversations/${CONV_ID}/read`)
        .set("Cookie", authCookie(USER_ONE_ID)),
      request(app)
        .post(`/api/messages/conversations/${CONV_ID}/messages/${MSG_ID}/reactions`)
        .set("Cookie", authCookie(USER_ONE_ID))
        .send({ emoji: "👍" }),
      request(app)
        .delete(`/api/messages/conversations/${CONV_ID}/messages/${MSG_ID}/reactions`)
        .set("Cookie", authCookie(USER_ONE_ID)),
    ];

    const results = await Promise.all(checks);
    for (const res of results) {
      expect(res.status).toBe(403);
      expect(res.body.message).toMatch(/not part of this conversation/i);
    }
  });

  it("supports idempotent text message retries via clientMessageId", async () => {
    Conversation.findById.mockResolvedValue({
      _id: CONV_ID,
      participants: [USER_ONE_ID, USER_TWO_ID],
    });
    const existing = {
      _id: MSG_ID,
      conversation: CONV_ID,
      sender: USER_ONE_ID,
      messageType: "text",
      content: "Idempotent text",
      clientMessageId: "text-key-1",
      populate: jest.fn().mockResolvedValue(true),
    };
    Message.findOne.mockResolvedValue(existing);

    const emitMock = jest.fn();
    app.set("io", { to: jest.fn().mockReturnValue({ emit: emitMock }) });

    const res = await request(app)
      .post(`/api/messages/conversations/${CONV_ID}/messages`)
      .set("Cookie", authCookie(USER_ONE_ID))
      .send({ content: "Idempotent text", clientMessageId: "text-key-1" });

    expect(res.status).toBe(200);
    expect(res.body.message._id).toBe(MSG_ID);
    expect(Message.create).not.toHaveBeenCalled();
    expect(emitMock).not.toHaveBeenCalled();
  });

  it("safely escapes special regex characters in conversation search queries", async () => {
    User.find.mockReturnValue(makeQuery([]));
    Conversation.find.mockReturnValue(makeQuery([]));
    Conversation.countDocuments.mockResolvedValue(0);
    Message.aggregate.mockResolvedValue([]);

    const res = await request(app)
      .get("/api/messages/conversations/search?q=.*%2B%3F%5E%24%28%29%5B%5D")
      .set("Cookie", authCookie(USER_ONE_ID));

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });
});

