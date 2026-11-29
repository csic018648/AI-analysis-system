#!/usr/bin/env bash
# Generates synthetic test media (requires ffmpeg, python3 with Pillow + numpy).
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p fixtures && cd fixtures
ffmpeg -y -loglevel error -f lavfi -i "testsrc2=size=1280x720:rate=24,format=yuv420p" -t 5 \
  -c:v libx264 -pix_fmt yuv420p -metadata comment="Made with Sora (OpenAI)" ai_like.mp4
ffmpeg -y -loglevel error -f lavfi -i "testsrc2=size=1280x720:rate=30,noise=alls=12:allf=t+u,format=yuv420p" \
  -f lavfi -i "sine=frequency=440:sample_rate=44100" -t 7.3 -c:v libx264 -crf 32 -preset veryfast -c:a aac -pix_fmt yuv420p \
  -movflags +use_metadata_tags -metadata creation_time="2025-03-01T10:00:00Z" \
  -metadata "com.apple.quicktime.make=Apple" -metadata "com.apple.quicktime.model=iPhone 15 Pro" phone_like.mp4
ffmpeg -y -loglevel error -f lavfi -i "testsrc2=size=640x360:rate=25" -t 3 -c:v libvpx-vp9 -b:v 500k clip.webm
python3 - <<'PY'
from PIL import Image, PngImagePlugin, ImageDraw, ImageFilter
import random, numpy as np
random.seed(1); np.random.seed(1)
img = Image.new('RGB', (1024, 1024), (120, 160, 210))
d = ImageDraw.Draw(img)
for i in range(30):
    x, y = random.randint(0, 900), random.randint(0, 900)
    d.ellipse([x, y, x + 120, y + 120], fill=(random.randint(0,255), random.randint(0,255), random.randint(0,255)))
img = img.filter(ImageFilter.GaussianBlur(3))
info = PngImagePlugin.PngInfo()
info.add_text('parameters', 'a photo of a cat astronaut\nNegative prompt: blurry\nSteps: 30, Sampler: DPM++ 2M Karras, CFG scale: 7, Seed: 1234')
img.save('sd_image.png', pnginfo=info)
arr = np.clip(np.array(img.resize((1600, 1200))).astype(np.int16) + np.random.normal(0, 9, (1200, 1600, 3)), 0, 255).astype('uint8')
ph = Image.fromarray(arr)
ex = Image.Exif()
ex[0x010f] = 'Canon'; ex[0x0110] = 'Canon EOS R6'; ex[0x0131] = 'Firmware 1.8.1'
ifd = ex.get_ifd(0x8769)
ifd[0x9003] = '2025:03:01 10:00:00'; ifd[0x829a] = (1, 250); ifd[0x920a] = (50, 1); ifd[0x8827] = 400
ph.save('camera_photo.jpg', quality=92, exif=ex)
Image.new('RGB', (800, 500), (250, 250, 250)).save('plain.png')
PY
echo "fixtures ready"
