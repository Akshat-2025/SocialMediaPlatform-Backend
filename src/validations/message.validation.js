const { z } = require("zod");

const sendMessageSchema = z.object({
  content: z
    .string({
      required_error: "Message cannot be empty",
      invalid_type_error: "Message cannot be empty",
    })
    .trim()
    .min(1, "Message cannot be empty")
    .max(2000, "Message is too long"),
  clientMessageId: z
    .string({ invalid_type_error: "Invalid clientMessageId" })
    .trim()
    .max(100, "clientMessageId is too long")
    .optional()
    .transform((val) => (val === "" ? undefined : val)),
  replyTo: z.string().nullable().optional(),
});

const sendImageMessageSchema = z.object({
  content: z
    .string({ invalid_type_error: "Caption must be a string" })
    .trim()
    .max(2000, "Message is too long")
    .optional()
    .default(""),
  clientMessageId: z
    .string({ invalid_type_error: "Invalid clientMessageId" })
    .trim()
    .max(100, "clientMessageId is too long")
    .optional()
    .transform((val) => (val === "" ? undefined : val)),
  replyTo: z
    .union([z.string().trim(), z.null()])
    .optional()
    .transform((val) => (val === "" ? null : val)),
});

const reactionSchema = z.object({
  emoji: z
    .string({
      required_error: "Emoji is required",
      invalid_type_error: "Emoji is required",
    })
    .trim()
    .min(1, "Emoji cannot be empty")
    .max(16, "Emoji is too long"),
});

module.exports = { sendMessageSchema, sendImageMessageSchema, reactionSchema };
