"""Small, strict GIF checker for chat GIFs (0.5.0; standard library only).

GIFs are NOT re-encoded (that would stop the animation). Instead the file is read block by block and rebuilt with
only the blocks needed to draw it:
- kept: the header and screen size, colour tables, frames (image data copied as is), frame timing/transparency
  ("graphic control") and the standard "loop forever" note (NETSCAPE2.0 / ANIMEXTS1.0);
- dropped: comments, plain-text blocks, every other application block (XMP metadata, editor notes, ...) and
  anything after the end marker.
Anything that isn't a well-formed GIF is refused. Size limits keep a phone from choking on a "GIF bomb".
"""

MAX_DIM = 4096                 # width or height of the GIF (and of each frame)
MAX_FRAMES = 3000
MAX_PIXELS = 400_000_000       # all frames' pixels added up (e.g. 500 x 500 x 1600 frames)
LOOP_APPS = (b"NETSCAPE2.0", b"ANIMEXTS1.0")


class BadImage(ValueError):
    pass


def _blocks(data, i):
    """Walk data sub-blocks starting at i; returns the index just after the 0 terminator."""
    n = len(data)
    while True:
        if i >= n:
            raise BadImage("truncated")
        size = data[i]
        i += 1
        if size == 0:
            return i
        i += size
        if i > n:
            raise BadImage("truncated")


def clean(data):
    """Returns (clean_bytes, width, height, frames). Raises BadImage."""
    if len(data) < 32 or data[:6] not in (b"GIF87a", b"GIF89a"):
        raise BadImage("not-a-gif")
    width = data[6] | (data[7] << 8)
    height = data[8] | (data[9] << 8)
    if not (1 <= width <= MAX_DIM and 1 <= height <= MAX_DIM):
        raise BadImage("bad-size")
    packed = data[10]
    i = 13
    if packed & 0x80:
        i += 3 * (2 ** ((packed & 7) + 1))
    if i > len(data):
        raise BadImage("truncated")
    out = bytearray(data[:i])
    frames = pixels = 0
    n = len(data)
    while True:
        if i >= n:
            if frames:            # some encoders forget the end marker: add it
                break
            raise BadImage("truncated")
        b = data[i]
        if b == 0x3B:             # end marker; anything after it is dropped
            break
        if b == 0x21:             # extension block
            if i + 2 > n:
                raise BadImage("truncated")
            label = data[i + 1]
            end = _blocks(data, i + 2)
            keep = False
            if label == 0xF9:     # graphic control: frame delay, transparency
                keep = data[i + 2] == 4 and end - (i + 2) == 6
                if not keep:
                    raise BadImage("bad-frame-timing")
            elif label == 0xFF:   # application block: keep only the standard "loop" note
                keep = data[i + 2] == 11 and bytes(data[i + 3:i + 14]) in LOOP_APPS
            if keep:
                out += data[i:end]
            i = end
            continue
        if b == 0x2C:             # a frame
            if i + 10 > n:
                raise BadImage("truncated")
            fw = data[i + 5] | (data[i + 6] << 8)
            fh = data[i + 7] | (data[i + 8] << 8)
            if not (1 <= fw <= MAX_DIM and 1 <= fh <= MAX_DIM):
                raise BadImage("bad-frame-size")
            fp = data[i + 9]
            j = i + 10
            if fp & 0x80:
                j += 3 * (2 ** ((fp & 7) + 1))
            if j >= n:
                raise BadImage("truncated")
            if not 1 <= data[j] <= 11:   # LZW minimum code size
                raise BadImage("bad-frame-data")
            end = _blocks(data, j + 1)
            frames += 1
            pixels += fw * fh
            if frames > MAX_FRAMES:
                raise BadImage("too-many-frames")
            if pixels > MAX_PIXELS:
                raise BadImage("too-big-animation")
            out += data[i:end]
            i = end
            continue
        raise BadImage("bad-block")
    if not frames:
        raise BadImage("no-image-data")
    out.append(0x3B)
    return bytes(out), width, height, frames


def is_gif(data):
    return data[:6] in (b"GIF87a", b"GIF89a")
