#!/usr/bin/env bash
# Build the JXL encoder to WebAssembly inside the official emsdk Docker image.
# Output: web/src/wasm/jxl_enc.{js,wasm}
#
# Usage: wasm/jxl/build.sh   (first run clones libjxl if missing)
set -euo pipefail
cd "$(dirname "$0")"

LIBJXL_VERSION=v0.11.1
EMSDK_IMAGE=emscripten/emsdk:4.0.10

if [ ! -d libjxl ]; then
  git clone --depth 1 --branch "$LIBJXL_VERSION" --recurse-submodules --shallow-submodules \
    https://github.com/libjxl/libjxl.git libjxl
fi

ROOT="$(cd ../.. && pwd)"
mkdir -p "$ROOT/web/src/wasm"

DOCKER_PLATFORM=()
if [ "$(uname -m)" != "x86_64" ]; then
  DOCKER_PLATFORM=(--platform linux/amd64)
fi

docker run --rm "${DOCKER_PLATFORM[@]}" -u "$(id -u):$(id -g)" -e EM_CACHE=/src/wasm/jxl/.emcache \
  -v "$ROOT":/src -w /src/wasm/jxl "$EMSDK_IMAGE" bash -euc '
SIMD="-msimd128"
emcmake cmake -S libjxl -B build \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_C_FLAGS="$SIMD" -DCMAKE_CXX_FLAGS="$SIMD" \
  -DBUILD_SHARED_LIBS=OFF -DBUILD_TESTING=OFF \
  -DJPEGXL_STATIC=ON \
  -DJPEGXL_ENABLE_TOOLS=OFF -DJPEGXL_ENABLE_DEVTOOLS=OFF \
  -DJPEGXL_ENABLE_BENCHMARK=OFF -DJPEGXL_ENABLE_EXAMPLES=OFF \
  -DJPEGXL_ENABLE_DOXYGEN=OFF -DJPEGXL_ENABLE_MANPAGES=OFF \
  -DJPEGXL_ENABLE_JNI=OFF -DJPEGXL_ENABLE_SJPEG=OFF -DJPEGXL_ENABLE_OPENEXR=OFF \
  -DJPEGXL_ENABLE_JPEGLI=OFF -DJPEGXL_ENABLE_TRANSCODE_JPEG=OFF \
  -DJPEGXL_ENABLE_PLUGINS=OFF -DJPEGXL_ENABLE_SKCMS=ON \
  -DJPEGXL_BUNDLE_LIBPNG=OFF -DJPEGXL_ENABLE_AVX512=OFF
cmake --build build --target jxl jxl_cms -j"$(nproc)"

LIBS=$(find build -name "libjxl.a" -o -name "libjxl_cms.a" -o -name "libhwy.a" \
       -o -name "libbrotli*.a" | tr "\n" " ")
echo "linking: $LIBS"
# Compile the wrapper as C, link with em++ so libc++ (needed by libjxl) is pulled in.
emcc -O3 $SIMD -c encoder.c -Ilibjxl/lib/include -Ibuild/lib/include -o build/encoder.o
em++ -O3 $SIMD build/encoder.o $LIBS \
  -o /src/web/src/wasm/jxl_enc.js \
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=createJxlEncoder \
  -sENVIRONMENT=web,worker,node -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=4GB \
  -sEXPORTED_FUNCTIONS=_malloc,_free,_jxl_encode_pq16,_jxl_encode_pq16_meta,_jxl_output,_jxl_free_output \
  -sEXPORTED_RUNTIME_METHODS=HEAPU8,HEAPU16
'
ls -la "$ROOT/web/src/wasm"
