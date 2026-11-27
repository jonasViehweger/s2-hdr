// Minimal libjxl wrapper for the browser: encode interleaved 16-bit RGB that is already
// PQ-encoded with Rec.2020 primaries (i.e. what render.py writes into its PNG) to an HDR JXL.
//
// JS usage (see web/src/jxl.js):
//   ptr = _malloc(n); HEAPU16.set(...); size = _jxl_encode_pq16(ptr, w, h, distance, effort)
//   bytes = HEAPU8.subarray(_jxl_output(), _jxl_output() + size)
// jxl_encode_pq16_meta additionally stores Exif and/or XMP metadata boxes, which switches the
// output from a bare codestream to the JXL container (ISO BMFF style boxes).

#include <emscripten.h>
#include <jxl/encode.h>
#include <stdlib.h>
#include <string.h>

static uint8_t *out_buf = NULL;
static size_t out_size = 0;

EMSCRIPTEN_KEEPALIVE uint8_t *jxl_output(void) { return out_buf; }

EMSCRIPTEN_KEEPALIVE void jxl_free_output(void) {
  free(out_buf);
  out_buf = NULL;
  out_size = 0;
}

// Returns the encoded size in bytes, or a negative error code.
// exif: payload of the "Exif" box, i.e. a 4-byte big-endian offset to the TIFF header followed by
//       the TIFF-structured Exif data (NULL/0 for none).
// xmp:  XMP packet (UTF-8 XML) for the "xml " box (NULL/0 for none).
EMSCRIPTEN_KEEPALIVE int jxl_encode_pq16_meta(const uint16_t *pixels, uint32_t width,
                                              uint32_t height, float distance, int effort,
                                              const uint8_t *exif, uint32_t exif_len,
                                              const uint8_t *xmp, uint32_t xmp_len) {
  jxl_free_output();
  JxlEncoder *enc = JxlEncoderCreate(NULL);
  if (!enc) return -1;
  int ret = -2;

  JxlBasicInfo info;
  JxlEncoderInitBasicInfo(&info);
  info.xsize = width;
  info.ysize = height;
  info.bits_per_sample = 16;
  info.num_color_channels = 3;
  info.uses_original_profile = JXL_FALSE;  // lossy, XYB internally
  info.intensity_target = 10000.0f;         // PQ signals absolute luminance up to 10000 nits
  if (JxlEncoderSetBasicInfo(enc, &info) != JXL_ENC_SUCCESS) goto done;

  JxlColorEncoding color;
  memset(&color, 0, sizeof(color));
  color.color_space = JXL_COLOR_SPACE_RGB;
  color.white_point = JXL_WHITE_POINT_D65;
  color.primaries = JXL_PRIMARIES_2100;
  color.transfer_function = JXL_TRANSFER_FUNCTION_PQ;
  color.rendering_intent = JXL_RENDERING_INTENT_RELATIVE;
  ret = -3;
  if (JxlEncoderSetColorEncoding(enc, &color) != JXL_ENC_SUCCESS) goto done;

  if (exif_len || xmp_len) {
    // Metadata boxes go before the codestream so readers find them without scanning the image.
    ret = -6;
    if (JxlEncoderUseContainer(enc, JXL_TRUE) != JXL_ENC_SUCCESS) goto done;
    if (JxlEncoderUseBoxes(enc) != JXL_ENC_SUCCESS) goto done;
    if (exif_len && JxlEncoderAddBox(enc, "Exif", exif, exif_len, JXL_FALSE) != JXL_ENC_SUCCESS)
      goto done;
    if (xmp_len && JxlEncoderAddBox(enc, "xml ", xmp, xmp_len, JXL_FALSE) != JXL_ENC_SUCCESS)
      goto done;
    JxlEncoderCloseBoxes(enc);
  }

  JxlEncoderFrameSettings *fs = JxlEncoderFrameSettingsCreate(enc, NULL);
  JxlEncoderSetFrameDistance(fs, distance);
  JxlEncoderFrameSettingsSetOption(fs, JXL_ENC_FRAME_SETTING_EFFORT, effort);

  JxlPixelFormat fmt = {3, JXL_TYPE_UINT16, JXL_NATIVE_ENDIAN, 0};
  ret = -4;
  if (JxlEncoderAddImageFrame(fs, &fmt, pixels, (size_t)width * height * 3 * 2) !=
      JXL_ENC_SUCCESS)
    goto done;
  JxlEncoderCloseInput(enc);

  size_t cap = 1 << 20;
  out_buf = malloc(cap);
  uint8_t *next = out_buf;
  size_t avail = cap;
  JxlEncoderStatus st;
  while ((st = JxlEncoderProcessOutput(enc, &next, &avail)) == JXL_ENC_NEED_MORE_OUTPUT) {
    size_t used = next - out_buf;
    cap *= 2;
    out_buf = realloc(out_buf, cap);
    next = out_buf + used;
    avail = cap - used;
  }
  ret = -5;
  if (st != JXL_ENC_SUCCESS) goto done;
  out_size = next - out_buf;
  ret = (int)out_size;

done:
  JxlEncoderDestroy(enc);
  return ret;
}

EMSCRIPTEN_KEEPALIVE int jxl_encode_pq16(const uint16_t *pixels, uint32_t width, uint32_t height,
                                         float distance, int effort) {
  return jxl_encode_pq16_meta(pixels, width, height, distance, effort, NULL, 0, NULL, 0);
}
