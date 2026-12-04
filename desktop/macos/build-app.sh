#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BOARD_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
APP_NAME="AgentBoard"
APP_BUNDLE="$SCRIPT_DIR/${APP_NAME}.app"
CONTENTS_DIR="$APP_BUNDLE/Contents"
MACOS_DIR="$CONTENTS_DIR/MacOS"
RESOURCES_DIR="$CONTENTS_DIR/Resources"
# 版本号只有一个来源：server.mjs 里的 VERSION，「简介」里显示的版本必须与看板一致
APP_VERSION="$(sed -nE "s/^const VERSION = '([^']+)';/\1/p" "$BOARD_DIR/server.mjs")"
if [[ -z "$APP_VERSION" ]]; then
  echo "Error: 无法从 server.mjs 读取 VERSION" >&2
  exit 1
fi

if ! command -v swiftc >/dev/null 2>&1; then
  echo "Error: swiftc 未安装，请先安装 Xcode Command Line Tools（xcode-select --install）" >&2
  exit 1
fi

rm -rf "$APP_BUNDLE"
mkdir -p "$MACOS_DIR" "$RESOURCES_DIR"

# 1. 生成应用图标（优先使用设计稿 app-icon-source.jpg 并加 macOS 圆角透明蒙版，零第三方依赖）
ICONSET_DIR="$(mktemp -d "${TMPDIR:-/tmp}/agentboard-icon.XXXXXX.iconset")"
trap 'rm -rf "$ICONSET_DIR"' EXIT
ICON_SRC="$SCRIPT_DIR/app-icon-source.jpg"

if [[ -f "$ICON_SRC" ]]; then
  sips -s format png -z 1024 1024 "$ICON_SRC" --out "$ICONSET_DIR/raw_1024.png" >/dev/null
fi

python3 - "$ICONSET_DIR" <<'PY'
import os, struct, subprocess, sys, zlib

out_dir = sys.argv[1]
raw_png = os.path.join(out_dir, "raw_1024.png")
base_png = os.path.join(out_dir, "base_1024.png")
W = H = 1024

def chunk(tag, data):
    return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xffffffff)

def paeth(a, b, c):
    p = a + b - c
    pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
    return a if pa <= pb and pa <= pc else (b if pb <= pc else c)

def decode_png_rgba(path):
    data = open(path, "rb").read()
    pos, idat = 8, bytearray()
    bpp = 4
    while pos < len(data):
        ln = struct.unpack(">I", data[pos:pos+4])[0]
        tag = data[pos+4:pos+8]
        body = data[pos+8:pos+8+ln]
        if tag == b"IHDR":
            w, h, _, ctype = struct.unpack(">IIBB", body[:10])
            bpp = 4 if ctype == 6 else 3
        elif tag == b"IDAT":
            idat.extend(body)
        elif tag == b"IEND":
            break
        pos += 12 + ln
    raw = zlib.decompress(bytes(idat))
    stride = w * bpp
    out = bytearray()
    prev = bytearray(stride)
    idx = 0
    for _ in range(h):
        ftype = raw[idx]; idx += 1
        row = bytearray(raw[idx:idx+stride]); idx += stride
        for i in range(stride):
            a = row[i - bpp] if i >= bpp else 0
            b = prev[i]
            c = prev[i - bpp] if i >= bpp else 0
            if ftype == 1: row[i] = (row[i] + a) & 0xff
            elif ftype == 2: row[i] = (row[i] + b) & 0xff
            elif ftype == 3: row[i] = (row[i] + ((a + b) >> 1)) & 0xff
            elif ftype == 4: row[i] = (row[i] + paeth(a, b, c)) & 0xff
        prev = row
        if bpp == 4:
            out.extend(row)
        else:
            for i in range(0, stride, 3):
                out.extend((row[i], row[i+1], row[i+2], 255))
    return out

if os.path.exists(raw_png):
    pixels = decode_png_rgba(raw_png)
    os.remove(raw_png)
else:
    pixels = None

raw = bytearray()
cx, cy = W / 2.0, H / 2.0
for y in range(H):
    raw.append(0)
    for x in range(W):
        dx = max(abs(x - cx) - 360, 0)
        dy = max(abs(y - cy) - 360, 0)
        dist = (dx * dx + dy * dy) ** 0.5
        if dist > 108:
            raw.extend((0, 0, 0, 0))
            continue
        alpha = 255 if dist <= 105 else int(max(0, min(255, (108 - dist) / 3.0 * 255)))
        if pixels is not None:
            p = (y * W + x) * 4
            raw.extend((pixels[p], pixels[p+1], pixels[p+2], alpha))
        else:
            r = int(12 + (x / W) * 10)
            g = int(20 + (y / H) * 26)
            b = int(38 + ((W - x) / W) * 20)
            if (256 <= x <= 468) and (276 <= y <= 748): r, g, b = 34, 197, 94
            elif (512 <= x <= 768) and (276 <= y <= 468): r, g, b = 56, 189, 248
            elif (512 <= x <= 768) and (512 <= y <= 748): r, g, b = 110, 231, 183
            raw.extend((r, g, b, alpha))

ihdr = struct.pack(">IIBBBBB", W, H, 8, 6, 0, 0, 0)
idat = zlib.compress(bytes(raw), 6)
with open(base_png, "wb") as f:
    f.write(b"\x89PNG\r\n\x1a\n")
    f.write(chunk(b"IHDR", ihdr))
    f.write(chunk(b"IDAT", idat))
    f.write(chunk(b"IEND", b""))

for px, name in [
    (16, "icon_16x16.png"), (32, "icon_16x16@2x.png"),
    (32, "icon_32x32.png"), (64, "icon_32x32@2x.png"),
    (128, "icon_128x128.png"), (256, "icon_128x128@2x.png"),
    (256, "icon_256x256.png"), (512, "icon_256x256@2x.png"),
    (512, "icon_512x512.png"), (1024, "icon_512x512@2x.png"),
]:
    subprocess.run(["sips", "-z", str(px), str(px), base_png, "--out", os.path.join(out_dir, name)], check=True, stdout=subprocess.DEVNULL)
os.remove(base_png)
PY

iconutil -c icns "$ICONSET_DIR" -o "$RESOURCES_DIR/AppIcon.icns"

# 2. 生成 Info.plist
cat > "$CONTENTS_DIR/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>Agent Board</string>
  <key>CFBundleDisplayName</key>
  <string>Agent Board</string>
  <key>CFBundleIdentifier</key>
  <string>com.local.agent-board.app</string>
  <key>CFBundleVersion</key>
  <string>${APP_VERSION}</string>
  <key>CFBundleShortVersionString</key>
  <string>${APP_VERSION}</string>
  <key>CFBundleExecutable</key>
  <string>${APP_NAME}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>LSMinimumSystemVersion</key>
  <string>12.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>AgentBoardDir</key>
  <string>${BOARD_DIR}</string>
</dict>
</plist>
EOF

# 3. 内置服务端核心文件到 Contents/Resources/board/，保证 Release 分发包开箱即用
#    根目录下的 .mjs 全是运行时模块（server.mjs 逐个 import，少拷一个桌面版就起不来）；测试在 test/，不打包
BUNDLED_BOARD="$RESOURCES_DIR/board"
mkdir -p "$BUNDLED_BOARD"
cp "$BOARD_DIR"/*.mjs "$BUNDLED_BOARD/"
cp -R "$BOARD_DIR/public" "$BUNDLED_BOARD/public"
cp -R "$BOARD_DIR/runtime" "$BUNDLED_BOARD/runtime"

# 4. 编译 Swift 原生可执行文件
swiftc -O \
  -framework AppKit \
  -framework WebKit \
  -framework Foundation \
  "$SCRIPT_DIR/AgentBoard.swift" \
  -o "$MACOS_DIR/$APP_NAME"

chmod +x "$MACOS_DIR/$APP_NAME"
# 链接器留下的签名只盖住可执行文件，整包再签一次（ad-hoc，不需要开发者证书），否则 codesign 校验报资源清单缺失
codesign --force --sign - "$APP_BUNDLE" >/dev/null
echo "已生成桌面应用：$APP_BUNDLE"

if [[ "${1:-}" == "--install" ]]; then
  DEST_DIR="$HOME/Applications"
  mkdir -p "$DEST_DIR"
  rm -rf "$DEST_DIR/${APP_NAME}.app"
  cp -R "$APP_BUNDLE" "$DEST_DIR/${APP_NAME}.app"
  echo "已安装到：$DEST_DIR/${APP_NAME}.app"
fi
