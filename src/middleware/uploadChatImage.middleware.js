const multer = require("multer");

const ALLOWED_CHAT_IMAGE_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/jpg",
];

const parsedMaxMb = parseInt(process.env.CHAT_IMAGE_MAX_MB, 10);
const CHAT_IMAGE_MAX_MB = Number.isFinite(parsedMaxMb) && parsedMaxMb > 0 ? parsedMaxMb : 5;
const CHAT_IMAGE_MAX_BYTES = CHAT_IMAGE_MAX_MB * 1024 * 1024;

// Store uploaded image in memory briefly so we can sniff magic bytes and stream
// to Cloudinary without writing temporary files to disk.
const storage = multer.memoryStorage();

const fileFilter = (req, file, cb) => {
  if (ALLOWED_CHAT_IMAGE_MIME_TYPES.includes(file.mimetype)) {
    cb(null, true);
  } else {
    cb(new Error("Only JPEG, PNG, and WebP images are allowed"), false);
  }
};

const uploadChatImage = multer({
  storage,
  fileFilter,
  limits: {
    fileSize: CHAT_IMAGE_MAX_BYTES,
    files: 1,
  },
});

/**
 * Wraps Multer single-image upload so size, field-name, and MIME filter errors
 * return consistent 400 JSON errors instead of falling through as 500s.
 */
const handleChatImageUpload = (req, res, next) => {
  uploadChatImage.single("image")(req, res, (err) => {
    if (!err) return next();

    if (err instanceof multer.MulterError) {
      if (err.code === "LIMIT_FILE_SIZE") {
        return res.status(400).json({
          success: false,
          message: `Image exceeds the ${CHAT_IMAGE_MAX_MB}MB limit`,
        });
      }
      if (err.code === "LIMIT_UNEXPECTED_FILE") {
        return res.status(400).json({
          success: false,
          message: "Unexpected file field. Use 'image' field for chat image upload",
        });
      }
      return res.status(400).json({
        success: false,
        message: err.message || "Invalid file upload",
      });
    }

    return res.status(400).json({
      success: false,
      message: err.message || "Invalid image file",
    });
  });
};

module.exports = {
  uploadChatImage,
  handleChatImageUpload,
  ALLOWED_CHAT_IMAGE_MIME_TYPES,
  CHAT_IMAGE_MAX_MB,
  CHAT_IMAGE_MAX_BYTES,
};

