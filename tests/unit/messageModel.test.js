const mongoose = require("mongoose");
const Message = require("../../src/models/Message.model");
const { sendImageMessageSchema } = require("../../src/validations/message.validation");

const CONV_ID = new mongoose.Types.ObjectId();
const SENDER_ID = new mongoose.Types.ObjectId();

describe("Phase 7 – Message Model Schema Validation", () => {
  it("validates a standard text message and defaults messageType to 'text'", async () => {
    const msg = new Message({
      conversation: CONV_ID,
      sender: SENDER_ID,
      content: "Hello world",
    });

    await expect(msg.validate()).resolves.toBeUndefined();
    expect(msg.messageType).toBe("text");
    expect(msg.image).toBeNull();
  });

  it("rejects a text message with empty or whitespace-only content", async () => {
    const msg = new Message({
      conversation: CONV_ID,
      sender: SENDER_ID,
      messageType: "text",
      content: "   ",
    });

    await expect(msg.validate()).rejects.toThrow("Message content cannot be empty");
  });

  it("validates an image-only message (empty caption)", async () => {
    const msg = new Message({
      conversation: CONV_ID,
      sender: SENDER_ID,
      messageType: "image",
      image: {
        url: "https://res.cloudinary.com/demo/image/upload/v1/social-media/messages/abc.jpg",
        publicId: "social-media/messages/abc",
        width: 800,
        height: 600,
        format: "jpg",
        bytes: 12345,
      },
    });

    await expect(msg.validate()).resolves.toBeUndefined();
    expect(msg.messageType).toBe("image");
    expect(msg.content).toBe("");
    expect(msg.image.url).toContain("cloudinary.com");
  });

  it("validates an image message with a caption", async () => {
    const msg = new Message({
      conversation: CONV_ID,
      sender: SENDER_ID,
      messageType: "image",
      content: "Check out this photo!",
      image: {
        url: "https://res.cloudinary.com/demo/image/upload/v1/social-media/messages/abc.png",
        publicId: "social-media/messages/abc",
      },
    });

    await expect(msg.validate()).resolves.toBeUndefined();
    expect(msg.content).toBe("Check out this photo!");
  });

  it("rejects an image message missing image metadata", async () => {
    const msg = new Message({
      conversation: CONV_ID,
      sender: SENDER_ID,
      messageType: "image",
      content: "No image attached",
    });

    await expect(msg.validate()).rejects.toThrow(
      "Image message must include image url and publicId"
    );
  });

  it("rejects an image message missing image.publicId", async () => {
    const msg = new Message({
      conversation: CONV_ID,
      sender: SENDER_ID,
      messageType: "image",
      image: {
        url: "https://res.cloudinary.com/demo/image/upload/v1/x.jpg",
      },
    });

    await expect(msg.validate()).rejects.toThrow();
  });

  it("rejects unsupported messageType values (e.g. video/audio/file)", async () => {
    const msg = new Message({
      conversation: CONV_ID,
      sender: SENDER_ID,
      messageType: "video",
      content: "hi",
    });

    await expect(msg.validate()).rejects.toThrow();
  });

  it("rejects a caption exceeding 2000 characters", async () => {
    const msg = new Message({
      conversation: CONV_ID,
      sender: SENDER_ID,
      messageType: "image",
      content: "a".repeat(2001),
      image: {
        url: "https://res.cloudinary.com/demo/image/upload/v1/x.jpg",
        publicId: "social-media/messages/x",
      },
    });

    await expect(msg.validate()).rejects.toThrow();
  });
});

describe("Phase 7 – sendImageMessageSchema Validation", () => {
  it("allows empty body for image-only messages", () => {
    const parsed = sendImageMessageSchema.safeParse({});
    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual({ content: "" });
  });

  it("trims caption and converts empty replyTo/clientMessageId strings cleanly", () => {
    const parsed = sendImageMessageSchema.safeParse({
      content: "  Nice shot!  ",
      replyTo: "   ",
      clientMessageId: "",
      imageUrl: "https://evil.example.com/spoof.jpg",
    });
    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual({
      content: "Nice shot!",
      replyTo: null,
      clientMessageId: undefined,
    });
    expect(parsed.data.imageUrl).toBeUndefined();
  });

  it("rejects captions longer than 2000 characters", () => {
    const parsed = sendImageMessageSchema.safeParse({
      content: "x".repeat(2001),
    });
    expect(parsed.success).toBe(false);
  });
});

