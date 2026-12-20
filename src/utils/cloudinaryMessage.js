const crypto = require("crypto");
const { Readable } = require("stream");
const cloudinary = require("../config/cloudinary");

const CHAT_IMAGE_FOLDER = "social-media/messages";

/**
 * Streams a validated chat image buffer to Cloudinary under a conversation-scoped
 * folder with a server-generated unique public_id so unrelated assets cannot be
 * overwritten.
 */
const uploadChatImage = (buffer, conversationId) =>
  new Promise((resolve, reject) => {
    const safeConversationId = String(conversationId || "").replace(/[^a-zA-Z0-9_-]/g, "");
    const folder = safeConversationId
      ? `${CHAT_IMAGE_FOLDER}/${safeConversationId}`
      : CHAT_IMAGE_FOLDER;
    const publicId = `msg_${crypto.randomUUID()}`;

    const uploadStream = cloudinary.uploader.upload_stream(
      {
        folder,
        public_id: publicId,
        resource_type: "image",
        unique_filename: true,
        overwrite: false,
        allowed_formats: ["jpg", "jpeg", "png", "webp"],
      },
      (error, result) => {
        if (error) reject(error);
        else resolve(result);
      }
    );

    Readable.from(buffer).pipe(uploadStream);
  });

/**
 * Best-effort cleanup of a newly uploaded chat image if database persistence
 * fails after upload. Only call with the public_id returned by this request's
 * uploadChatImage call.
 */
const destroyChatImage = (publicId) => {
  if (!publicId || typeof publicId !== "string") {
    return Promise.resolve();
  }
  return cloudinary.uploader.destroy(publicId, { resource_type: "image" });
};

module.exports = {
  uploadChatImage,
  destroyChatImage,
  CHAT_IMAGE_FOLDER,
};

