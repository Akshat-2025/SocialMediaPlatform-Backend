const mongoose = require("mongoose");

const messageImageSchema = new mongoose.Schema(
  {
    url: {
      type: String,
      required: true,
    },
    publicId: {
      type: String,
      required: true,
    },
    width: {
      type: Number,
      default: null,
    },
    height: {
      type: Number,
      default: null,
    },
    format: {
      type: String,
      default: "",
    },
    bytes: {
      type: Number,
      default: null,
    },
  },
  { _id: false }
);

const messageSchema = new mongoose.Schema(
  {
    conversation: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Conversation",
      required: true,
    },
    sender: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    // Phase 7: distinguish ordinary text messages from image messages
    messageType: {
      type: String,
      enum: ["text", "image"],
      default: "text",
    },
    content: {
      type: String,
      trim: true,
      maxlength: 2000,
      default: "",
    },
    // Phase 7: Cloudinary metadata for image messages; null for text messages
    image: {
      type: messageImageSchema,
      default: null,
    },
    // Optional client-supplied idempotency key to prevent duplicate messages on retry
    clientMessageId: {
      type: String,
      trim: true,
      maxlength: 100,
      default: undefined,
    },
    readBy: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    // Phase 5: tracks which participants have received (downloaded) the message.
    // Status derivation (per-recipient, never stored as an enum to avoid races):
    //   sent      = in neither deliveredTo nor readBy for that recipient
    //   delivered = in deliveredTo but NOT yet in readBy
    //   read      = in readBy (readBy implies delivered)
    //
    // Both arrays use $addToSet for idempotent writes — duplicate acks are safe.
    deliveredTo: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    // Phase 6: Reply-to-Message reference
    replyTo: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Message",
      default: null,
    },
    // Phase 6: Message Reactions
    reactions: [
      {
        user: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "User",
          required: true,
        },
        emoji: {
          type: String,
          required: true,
          trim: true,
        },
        createdAt: {
          type: Date,
          default: Date.now,
        },
      },
    ],
  },
  { timestamps: true }
);

// Enforce per-type payload invariants:
// - text messages require non-empty content
// - image messages require Cloudinary url + publicId (caption content is optional)
messageSchema.pre("validate", function (next) {
  if (this.messageType === "image") {
    if (!this.image || !this.image.url || !this.image.publicId) {
      return next(new Error("Image message must include image url and publicId"));
    }
  } else {
    if (!this.content || !this.content.trim()) {
      return next(new Error("Message content cannot be empty"));
    }
  }
  next();
});

messageSchema.index({ conversation: 1, createdAt: -1 });
// Efficiently find messages not yet delivered/read for a given conversation
messageSchema.index({ conversation: 1, deliveredTo: 1 });
messageSchema.index({ conversation: 1, readBy: 1 });
messageSchema.index({ replyTo: 1 });
messageSchema.index(
  { conversation: 1, sender: 1, clientMessageId: 1 },
  {
    unique: true,
    partialFilterExpression: { clientMessageId: { $type: "string" } },
  }
);

module.exports = mongoose.model("Message", messageSchema);
